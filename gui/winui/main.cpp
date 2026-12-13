#include <windows.h>
#include <windowsx.h>
#include <appmodel.h>
#include <commctrl.h>
#include <shobjidl.h>
#undef GetCurrentTime
#include <algorithm>
#include <fstream>
#include <functional>
#include <memory>
#include <thread>
#include <winrt/Windows.Foundation.h>
#include <winrt/Windows.Foundation.Collections.h>
#include <winrt/Microsoft.UI.Xaml.h>
#include <winrt/Microsoft.UI.Xaml.Automation.Peers.h>
#include <winrt/Microsoft.UI.Xaml.Controls.Primitives.h>
#include <winrt/Microsoft.UI.Xaml.Automation.h>
#include <winrt/Microsoft.UI.Xaml.Controls.h>
#include <winrt/Microsoft.UI.Xaml.Markup.h>
#include <winrt/Microsoft.UI.Xaml.Media.h>
#include <winrt/Microsoft.UI.Xaml.XamlTypeInfo.h>
#include <winrt/Microsoft.UI.Windowing.h>
#include <winrt/Microsoft.UI.Dispatching.h>
#include <winrt/Windows.ApplicationModel.DataTransfer.h>
#include "host_channel.h"
#include "tray.h"

using namespace winrt;
using namespace Microsoft::UI::Xaml;
using namespace Microsoft::UI::Xaml::Controls;
using namespace Windows::Data::Json;
using namespace Windows::ApplicationModel::DataTransfer;

const wchar_t* startupStage = UiText(L"加载 Windows App Runtime", L"Loading Windows App Runtime");

struct Runtime {
    PACKAGEDEPENDENCY_CONTEXT context{};
    PWSTR dependency{};
    HMODULE kernel = GetModuleHandleW(L"kernelbase.dll");

    void Load() {
        const auto create = reinterpret_cast<decltype(&TryCreatePackageDependency)>(
            GetProcAddress(kernel, "TryCreatePackageDependency"));
        const auto add = reinterpret_cast<decltype(&AddPackageDependency)>(
            GetProcAddress(kernel, "AddPackageDependency"));
        if (!create || !add) throw_hresult(E_NOTIMPL);
        PACKAGE_VERSION version{};
        version.Major = 2;
        version.Minor = 6;
        version.Build = 5;
        check_hresult(create(nullptr, L"Microsoft.WindowsAppRuntime.2_8wekyb3d8bbwe", version,
            PackageDependencyProcessorArchitectures_None, PackageDependencyLifetimeKind_Process,
            nullptr, CreatePackageDependencyOptions_None, &dependency));
        check_hresult(add(dependency, 0, AddPackageDependencyOptions_None, &context, nullptr));
    }
    ~Runtime() {
        if (context) {
            const auto remove = reinterpret_cast<decltype(&RemovePackageDependency)>(
                GetProcAddress(kernel, "RemovePackageDependency"));
            if (remove) remove(context);
        }
        if (dependency) {
            const auto erase = reinterpret_cast<decltype(&DeletePackageDependency)>(
                GetProcAddress(kernel, "DeletePackageDependency"));
            if (erase) erase(dependency);
            HeapFree(GetProcessHeap(), 0, dependency);
        }
    }
};

TextBlock Label(hstring const& text, wchar_t const* style = L"BodyTextBlockStyle") {
    auto markup = std::wstring(L"<TextBlock xmlns=\"http://schemas.microsoft.com/winfx/2006/xaml/presentation\" Style=\"{StaticResource ");
    markup += style;
    markup += L"}\" TextWrapping=\"Wrap\"/>";
    auto label = Markup::XamlReader::Load(hstring(markup)).as<TextBlock>();
    label.Text(text);
    return label;
}

template<class F> Button Action(hstring const& label, F callback) {
    Button button;
    button.Content(box_value(label));
    button.Click([callback](auto&&, auto&&) { callback(); });
    return button;
}

StackPanel Column(double spacing = 12) {
    StackPanel column;
    column.Spacing(spacing);
    return column;
}

Border Card(UIElement const& content) {
    auto card = Markup::XamlReader::Load(LR"xaml(
        <Border xmlns="http://schemas.microsoft.com/winfx/2006/xaml/presentation"
            Background="{ThemeResource CardBackgroundFillColorDefaultBrush}"
            BorderBrush="{ThemeResource CardStrokeColorDefaultBrush}"
            BorderThickness="1" CornerRadius="8" Padding="16,14"/>)xaml").as<Border>();
    card.Child(content);
    return card;
}

class MainWindow {
    Window window;
    HWND hwnd{};
    HICON image{};
    std::unique_ptr<Tray> tray;
    UINT taskbarCreated{};
    bool trayReady{}, busy{}, running{}, exiting{}, ready{}, syncingSettings{};
    bool autoStart{true}, polling{}, readyToClose{};
    std::function<void()> pendingAction;
    hstring root, url;
    HostChannel host;
    std::thread worker;
    Microsoft::UI::Dispatching::DispatcherQueueTimer timer{nullptr};
    TextBlock status{nullptr}, counts{nullptr}, address{nullptr}, folderPath{nullptr};
    InfoBar feedback{nullptr};
    TextBox code{nullptr}, activity{nullptr};
    Button serverButton{nullptr}, pairButton{nullptr}, copyButton{nullptr}, chooseButton{nullptr},
        refreshButton{nullptr};
    AppBarButton viewerButton{nullptr}, folderButton{nullptr};
    ToggleSwitch autoStartToggle{nullptr};
    std::wstring diagnostic;

    static constexpr UINT HideMessage = WM_APP + 2;

    void Log(hstring const& entry) {
        diagnostic += entry.c_str();
        diagnostic += L"\r\n";
        if (diagnostic.size() > 14000) {
            const auto newline = diagnostic.find(L'\n', diagnostic.size() - 12000);
            if (newline != std::wstring::npos) diagnostic.erase(0, newline + 1);
        }
        activity.Text(hstring(diagnostic));
    }

    void Notice(hstring const& title, hstring const& detail = {}, InfoBarSeverity severity = InfoBarSeverity::Informational) {
        feedback.Title(title);
        feedback.Message(detail);
        feedback.Severity(severity);
        feedback.IsOpen(true);
    }

    void Controls() {
        serverButton.Content(box_value(running ? UiText(L"停止服务", L"Stop service") : ready ? UiText(L"启动服务", L"Start service") : UiText(L"重试", L"Retry")));
        serverButton.IsEnabled(!busy && !exiting);
        pairButton.IsEnabled(running && !busy && !exiting);
        const bool showCode = running && !code.Text().empty();
        code.Visibility(showCode ? Visibility::Visible : Visibility::Collapsed);
        copyButton.Visibility(showCode ? Visibility::Visible : Visibility::Collapsed);
        chooseButton.IsEnabled(ready && !running && !busy && !exiting);
        viewerButton.IsEnabled(running && !exiting);
        folderButton.IsEnabled(ready);
        autoStartToggle.IsEnabled(ready && !busy && !exiting);
        refreshButton.IsEnabled(running && !busy && !exiting);
    }

    void AfterPoll(std::function<void()> action) {
        if (polling) {
            if (!pendingAction) pendingAction = std::move(action);
        } else {
            action();
        }
    }

    using Done = std::function<void(JsonObject const&)>;

    void Request(hstring const& action, Done done, JsonObject request = JsonObject(),
                 bool background = false, std::function<void()> failed = {}) {
        if (busy || exiting) return;
        if (worker.joinable()) worker.join();
        busy = true;
        polling = background;
        if (!background) {
            Controls();
            feedback.IsOpen(false);
        }
        request.SetNamedValue(L"action", JsonValue::CreateStringValue(action));
        auto queue = window.DispatcherQueue();
        worker = std::thread([this, queue, action, payload = request.Stringify(), done, background, failed] {
            init_apartment();
            hstring result, error;
            try {
                result = host.Request(JsonObject::Parse(payload)).Stringify();
            } catch (hresult_error const& ex) {
                error = ex.message();
            } catch (std::exception const& ex) {
                error = winrt::to_hstring(ex.what());
            }
            const bool connected = host.Connected();
            if (!connected) host.Close();
            queue.TryEnqueue([this, action, result, error, connected, done, background, failed] {
                busy = false;
                polling = false;
                if (exiting) { Finish(); return; }
                auto response = result.empty() ? JsonObject() : JsonObject::Parse(result);
                auto message = error.empty() ? response.GetNamedString(L"error", L"") : error;
                if (message.empty()) {
                    done(response);
                } else {
                    if (failed) failed();
                    if (!connected) {
                        running = false;
                        status.Text(UiText(L"服务进程已退出", L"Service process exited"));
                        counts.Text(L"");
                        code.Text(L"");
                        if (!ready) {
                            // The primary button can retry startup after the host is repaired.
                            serverButton.Content(box_value(UiText(L"重试", L"Retry")));
                        }
                    }
                    if (!background || !connected) {
                        Notice(UiText(L"操作失败", L"Operation failed"), message, InfoBarSeverity::Error);
                        Log(hstring(UiText(L"操作失败（", L"Operation failed (") + std::wstring(action) + UiText(L"）：", L"): ") + std::wstring(message)));
                    }
                }
                Controls();
                if (auto pending = std::exchange(pendingAction, {})) pending();
            });
            uninit_apartment();
        });
    }

    void Load(bool explicitStart = false) {
        Request(L"settings", [this, explicitStart](JsonObject const& response) {
            root = response.GetNamedString(L"root");
            url = hstring(L"http://127.0.0.1:" + std::to_wstring(static_cast<int>(response.GetNamedNumber(L"port"))));
            autoStart = response.GetNamedBoolean(L"auto_start");
            folderPath.Text(root);
            address.Text(url);
            ready = true;
            syncingSettings = true;
            autoStartToggle.IsOn(autoStart);
            syncingSettings = false;
            status.Text(UiText(L"已停止", L"Stopped"));
            if (autoStart || explicitStart) window.DispatcherQueue().TryEnqueue([this] { Start(); });
        });
    }

    void Refresh(bool background) {
        if (!running || busy || exiting) return;
        Request(L"status", [this](JsonObject const& response) {
            counts.Text(hstring(std::to_wstring(static_cast<long long>(response.GetNamedNumber(L"conversations"))) +
                UiText(L" 个会话  ·  ", L" conversations  ·  ") + std::to_wstring(static_cast<long long>(response.GetNamedNumber(L"events"))) + UiText(L" 条事件", L" events")));
        }, JsonObject(), background);
    }

    void Start() {
        if (busy || exiting || running) return;
        if (!ready) { Load(true); return; }
        status.Text(UiText(L"正在启动…", L"Starting…"));
        Request(L"start", [this](JsonObject const& response) {
            running = true;
            status.Text(UiText(L"正在运行", L"Running"));
            code.Text(response.GetNamedString(L"pairing_code", L""));
            if (response.GetNamedBoolean(L"pairing_code_pending", false))
                Notice(UiText(L"已有待使用的配对码", L"A pairing code is available"), UiText(L"可以生成新配对码来替换它。", L"Generate a new code to replace it."));
            Log(UiText(L"服务已启动", L"Service started"));
            window.DispatcherQueue().TryEnqueue([this] { Refresh(true); });
        }, JsonObject(), false, [this] { status.Text(UiText(L"启动失败", L"Failed to start")); });
    }

    void Stop() {
        if (busy || exiting) return;
        status.Text(UiText(L"正在停止…", L"Stopping…"));
        Request(L"stop", [this](auto const&) {
            running = false;
            status.Text(UiText(L"已停止", L"Stopped"));
            counts.Text(L"");
            code.Text(L"");
            Log(UiText(L"服务已停止", L"Service stopped"));
        }, JsonObject(), false, [this] { status.Text(UiText(L"停止失败", L"Failed to stop")); });
    }

    void Pair() {
        Request(L"pair", [this](JsonObject const& response) {
            code.Text(response.GetNamedString(L"pairing_code"));
            Notice(UiText(L"已生成配对码", L"Pairing code generated"));
            Log(UiText(L"已生成新的配对码", L"New pairing code generated"));
        });
    }

    void Copy() {
        try {
            DataPackage data;
            data.SetText(code.Text());
            Clipboard::SetContent(data);
            Clipboard::Flush();
            Notice(UiText(L"已复制配对码", L"Pairing code copied"));
        } catch (hresult_error const& error) {
            Notice(UiText(L"无法复制配对码", L"Could not copy pairing code"), error.message(), InfoBarSeverity::Error);
        }
    }

    void Save(hstring const& newRoot, bool startAutomatically) {
        JsonObject request;
        request.SetNamedValue(L"root", JsonValue::CreateStringValue(newRoot));
        request.SetNamedValue(L"auto_start", JsonValue::CreateBooleanValue(startAutomatically));
        Request(L"save", [this, newRoot, startAutomatically](auto const&) {
            root = newRoot;
            autoStart = startAutomatically;
            folderPath.Text(root);
        }, request, false, [this] {
            syncingSettings = true;
            autoStartToggle.IsOn(autoStart);
            syncingSettings = false;
        });
    }

    void ChooseFolder() {
        if (!ready || running || exiting) return;
        if (busy) {
            if (polling && !pendingAction) pendingAction = [this] { ChooseFolder(); };
            return;
        }
        try {
            com_ptr<IFileOpenDialog> dialog;
            check_hresult(CoCreateInstance(CLSID_FileOpenDialog, nullptr, CLSCTX_INPROC_SERVER,
                __uuidof(IFileOpenDialog), dialog.put_void()));
            check_hresult(dialog->SetOptions(FOS_PICKFOLDERS | FOS_FORCEFILESYSTEM | FOS_PATHMUSTEXIST));
            check_hresult(dialog->SetTitle(UiText(L"选择归档文件夹", L"Select archive folder")));
            com_ptr<IShellItem> current;
            if (SUCCEEDED(SHCreateItemFromParsingName(root.c_str(), nullptr, IID_PPV_ARGS(current.put()))))
                dialog->SetFolder(current.get());
            const auto result = dialog->Show(hwnd);
            if (result == HRESULT_FROM_WIN32(ERROR_CANCELLED)) return;
            check_hresult(result);
            com_ptr<IShellItem> chosen;
            check_hresult(dialog->GetResult(chosen.put()));
            PWSTR path{};
            check_hresult(chosen->GetDisplayName(SIGDN_FILESYSPATH, &path));
            hstring selected(path);
            CoTaskMemFree(path);
            Save(selected, autoStart);
        } catch (hresult_error const& ex) {
            Notice(UiText(L"无法选择归档文件夹", L"Could not select folder"), ex.message(), InfoBarSeverity::Error);
        }
    }

    void Open(hstring const& target, hstring const& failure) {
        if (reinterpret_cast<INT_PTR>(ShellExecuteW(hwnd, L"open", target.c_str(), nullptr, nullptr, SW_SHOWNORMAL)) <= 32)
            Notice(failure, {}, InfoBarSeverity::Error);
    }

    void OpenFolder() {
        if (!ready) return;
        const auto attributes = GetFileAttributesW(root.c_str());
        if (attributes == INVALID_FILE_ATTRIBUTES || !(attributes & FILE_ATTRIBUTE_DIRECTORY)) {
            Restore();
            Notice(UiText(L"归档文件夹尚未创建", L"Archive folder has not been created"));
            return;
        }
        Open(root, UiText(L"无法打开归档文件夹", L"Could not open archive folder"));
    }

    void OpenViewer() {
        if (running) Open(hstring(std::wstring(url) + L"/viewer"), UiText(L"无法打开查看器", L"Could not open viewer"));
    }

    void Restore() {
        ShowWindow(hwnd, SW_RESTORE);
        window.Activate();
        SetForegroundWindow(hwnd);
    }

    void Finish() {
        if (worker.joinable()) worker.join();
        worker = std::thread([this, queue = window.DispatcherQueue()] {
            host.Close();
            if (!queue.TryEnqueue([this] {
                if (worker.joinable()) worker.join();
                tray.reset();
                readyToClose = true;
                window.Close();
            })) {
                readyToClose = true;
            }
        });
    }

    void Exit() {
        if (exiting) return;
        exiting = true;
        status.Text(UiText(L"正在退出…", L"Exiting…"));
        timer.Stop();
        Controls();
        if (busy) return;
        Finish();
    }

    static LRESULT CALLBACK Procedure(HWND window, UINT message, WPARAM w, LPARAM l,
                                      UINT_PTR, DWORD_PTR data) {
        auto self = reinterpret_cast<MainWindow*>(data);
        if (self->taskbarCreated && message == self->taskbarCreated && self->tray) {
            self->trayReady = self->tray->Register();
            if (!self->trayReady) self->Restore();
        }
        if (message == WM_SIZE && w == SIZE_MINIMIZED && self->trayReady)
            PostMessageW(window, HideMessage, 0, 0);
        if (message == HideMessage) {
            if (self->trayReady && IsIconic(window)) ShowWindow(window, SW_HIDE);
            return 0;
        }
        if (message == Tray::Callback && self->tray) {
            switch (LOWORD(l)) {
            case NIN_SELECT:
            case NIN_KEYSELECT:
                self->Restore();
                break;
            case WM_CONTEXTMENU:
                switch (self->tray->Menu({GET_X_LPARAM(w), GET_Y_LPARAM(w)}, self->running, self->ready && (!self->busy || self->polling) && !self->exiting, self->ready)) {
                case Tray::Restore: self->Restore(); break;
                case Tray::Folder: self->OpenFolder(); break;
                case Tray::Viewer: self->OpenViewer(); break;
                case Tray::Server:
                    self->AfterPoll([self] { self->running ? self->Stop() : self->Start(); });
                    break;
                case Tray::Exit:
                    self->window.DispatcherQueue().TryEnqueue([self] { self->Exit(); });
                    break;
                }
                break;
            }
            return 0;
        }
        if (message == WM_NCDESTROY) RemoveWindowSubclass(window, Procedure, 1);
        return DefSubclassProc(window, message, w, l);
    }

    ScrollViewer Page(hstring const& title, StackPanel const& body) {
        const auto heading = Label(title, L"TitleTextBlockStyle");
        Automation::AutomationProperties::SetHeadingLevel(heading, Automation::Peers::AutomationHeadingLevel::Level1);
        body.Children().InsertAt(0, heading);
        body.Padding({24, 20, 24, 24});
        body.MaxWidth(860);
        body.HorizontalAlignment(HorizontalAlignment::Stretch);
        ScrollViewer page;
        page.Content(body);
        page.HorizontalScrollMode(ScrollMode::Disabled);
        page.VerticalScrollBarVisibility(ScrollBarVisibility::Auto);
        return page;
    }

    void Build() {
        startupStage = UiText(L"初始化导航", L"Initializing navigation");
        NavigationView navigation;
        navigation.PaneDisplayMode(NavigationViewPaneDisplayMode::Auto);
        navigation.CompactModeThresholdWidth(520);
        navigation.ExpandedModeThresholdWidth(780);
        navigation.OpenPaneLength(208);
        navigation.IsBackButtonVisible(NavigationViewBackButtonVisible::Collapsed);
        navigation.IsSettingsVisible(false);
        navigation.AlwaysShowHeader(false);

        startupStage = UiText(L"创建概览页", L"Creating overview");
        auto overview = Column(16);
        auto service = Column();
        status = Label(UiText(L"正在读取配置…", L"Reading settings…"), L"SubtitleTextBlockStyle");
        counts = Label(L"");
        address = Label(L"");
        address.IsTextSelectionEnabled(true);
        serverButton = Markup::XamlReader::Load(LR"xaml(
            <Button xmlns="http://schemas.microsoft.com/winfx/2006/xaml/presentation"
                Style="{StaticResource AccentButtonStyle}"/>)xaml").as<Button>();
        serverButton.Click([this](auto&&, auto&&) { AfterPoll([this] { running ? Stop() : Start(); }); });
        service.Children().Append(status);
        service.Children().Append(address);
        service.Children().Append(counts);
        service.Children().Append(serverButton);
        overview.Children().Append(Card(service));

        CommandBar commands;
        commands.DefaultLabelPosition(CommandBarDefaultLabelPosition::Right);
        commands.OverflowButtonVisibility(CommandBarOverflowButtonVisibility::Auto);
        AppBarButton viewer, folder;
        viewer.Label(UiText(L"打开查看器", L"Open viewer"));
        viewer.Icon(SymbolIcon(Symbol::OpenFile));
        viewer.Click([this](auto&&, auto&&) { OpenViewer(); });
        folder.Label(UiText(L"打开归档文件夹", L"Open folder"));
        folder.Icon(SymbolIcon(Symbol::Folder));
        folder.Click([this](auto&&, auto&&) { OpenFolder(); });
        commands.PrimaryCommands().Append(viewer);
        commands.PrimaryCommands().Append(folder);
        overview.Children().Append(commands);

        auto pairing = Column();
        pairing.Children().Append(Label(UiText(L"与扩展配对", L"Pair extension"), L"SubtitleTextBlockStyle"));
        pairButton = Action(UiText(L"生成配对码", L"Generate code"), [this] { AfterPoll([this] { Pair(); }); });
        copyButton = Action(UiText(L"复制配对码", L"Copy code"), [this] { Copy(); });
        code = TextBox();
        code.IsReadOnly(true);
        code.Header(box_value(UiText(L"一次性配对码", L"One-time pairing code")));
        StackPanel pairingActions;
        pairingActions.Orientation(Orientation::Horizontal);
        pairingActions.Spacing(8);
        pairingActions.Children().Append(pairButton);
        pairingActions.Children().Append(copyButton);
        pairing.Children().Append(code);
        pairing.Children().Append(pairingActions);
        overview.Children().Append(Card(pairing));

        startupStage = UiText(L"创建诊断页", L"Creating diagnostics");
        auto diagnostics = Column(16);
        refreshButton = Action(UiText(L"刷新归档计数", L"Refresh counts"), [this] { AfterPoll([this] { Refresh(false); }); });
        diagnostics.Children().Append(refreshButton);
        activity = TextBox();
        activity.Header(box_value(UiText(L"本次运行记录", L"Session log")));
        activity.IsReadOnly(true);
        activity.AcceptsReturn(true);
        activity.TextWrapping(TextWrapping::Wrap);
        activity.Height(260);
        ScrollViewer::SetVerticalScrollBarVisibility(activity, ScrollBarVisibility::Auto);
        diagnostics.Children().Append(activity);

        startupStage = UiText(L"创建设置页", L"Creating settings");
        auto settings = Column(16);
        auto storage = Column();
        storage.Children().Append(Label(UiText(L"归档文件夹", L"Archive folder"), L"SubtitleTextBlockStyle"));
        folderPath = Label(L"");
        folderPath.IsTextSelectionEnabled(true);
        storage.Children().Append(folderPath);
        chooseButton = Action(UiText(L"选择文件夹", L"Choose folder"), [this] { ChooseFolder(); });
        storage.Children().Append(chooseButton);
        settings.Children().Append(Card(storage));
        autoStartToggle = ToggleSwitch();
        autoStartToggle.Header(box_value(UiText(L"打开应用时启动服务", L"Start service when the app opens")));
        autoStartToggle.OnContent(box_value(UiText(L"开", L"On")));
        autoStartToggle.OffContent(box_value(UiText(L"关", L"Off")));
        autoStartToggle.Toggled([this](auto&&, auto&&) {
            if (ready && !syncingSettings) {
                AfterPoll([this] { Save(root, autoStartToggle.IsOn()); });
            }
        });
        settings.Children().Append(Card(autoStartToggle));
        settings.Children().Append(Action(UiText(L"退出应用", L"Quit app"), [this] { Exit(); }));

        auto homePage = Page(UiText(L"概览", L"Overview"), overview);
        auto diagPage = Page(UiText(L"诊断", L"Diagnostics"), diagnostics);
        auto settingsPage = Page(UiText(L"设置", L"Settings"), settings);
        NavigationViewItem home, diag, settingsItem;
        home.Content(box_value(UiText(L"概览", L"Overview")));
        home.Icon(SymbolIcon(Symbol::Home));
        diag.Content(box_value(UiText(L"诊断", L"Diagnostics")));
        diag.Icon(SymbolIcon(Symbol::ReportHacked));
        Automation::AutomationProperties::SetAutomationId(home, L"OverviewPage");
        Automation::AutomationProperties::SetAutomationId(diag, L"DiagnosticsPage");
        Automation::AutomationProperties::SetAutomationId(settingsItem, L"SettingsPage");
        navigation.MenuItems().Append(home);
        navigation.MenuItems().Append(diag);
        settingsItem.Content(box_value(UiText(L"设置", L"Settings")));
        settingsItem.Icon(SymbolIcon(Symbol::Setting));
        navigation.FooterMenuItems().Append(settingsItem);

        Grid content;
        RowDefinition messageRow;
        messageRow.Height(GridLengthHelper::Auto());
        content.RowDefinitions().Append(messageRow);
        content.RowDefinitions().Append(RowDefinition());
        feedback = InfoBar();
        feedback.Margin({24, 12, 24, 0});
        content.Children().Append(feedback);
        ContentControl pageHost;
        pageHost.VerticalContentAlignment(VerticalAlignment::Stretch);
        pageHost.HorizontalContentAlignment(HorizontalAlignment::Stretch);
        Grid::SetRow(pageHost, 1);
        content.Children().Append(pageHost);
        navigation.ItemInvoked([](NavigationView const& sender, auto&&) {
            if (sender.DisplayMode() == NavigationViewDisplayMode::Minimal)
                sender.IsPaneOpen(false);
        });
        navigation.Content(content);
        pageHost.Content(homePage);
        navigation.SelectedItem(home);
        navigation.SelectionChanged([=](NavigationView const&, NavigationViewSelectionChangedEventArgs const& args) {
            if (args.SelectedItem() == settingsItem) pageHost.Content(settingsPage);
            else if (args.SelectedItem() == diag) pageHost.Content(diagPage);
            else pageHost.Content(homePage);
        });

        viewerButton = viewer;
        folderButton = folder;
        startupStage = UiText(L"设置 WinUI 标题栏", L"Setting up title bar");
        Grid shell;
        RowDefinition titleRow;
        titleRow.Height({48, GridUnitType::Pixel});
        shell.RowDefinitions().Append(titleRow);
        shell.RowDefinitions().Append(RowDefinition());
        Microsoft::UI::Xaml::Controls::TitleBar titleBar;
        titleBar.Title(window.Title());
        Automation::AutomationProperties::SetAutomationId(titleBar, L"MainTitleBar");
        titleBar.IsPaneToggleButtonVisible(true);
        titleBar.PaneToggleRequested([navigation](auto&&, auto&&) {
            navigation.IsPaneOpen(!navigation.IsPaneOpen());
        });
        navigation.IsPaneToggleButtonVisible(false);
        shell.Children().Append(titleBar);
        Grid::SetRow(navigation, 1);
        shell.Children().Append(navigation);
        window.Content(shell);
        window.ExtendsContentIntoTitleBar(true);
        window.SetTitleBar(titleBar);
        window.AppWindow().TitleBar().PreferredHeightOption(Microsoft::UI::Windowing::TitleBarHeightOption::Tall);
        Controls();
    }

public:
    MainWindow() {
        startupStage = UiText(L"创建窗口", L"Creating window");
        window.Title(L"CCA Archive Server");
        window.SystemBackdrop(Media::MicaBackdrop());
        startupStage = UiText(L"获取原生窗口", L"Getting window handle");
        EnumThreadWindows(GetCurrentThreadId(), [](HWND candidate, LPARAM destination) -> BOOL {
            wchar_t title[32]{};
            GetWindowTextW(candidate, title, ARRAYSIZE(title));
            if (wcscmp(title, L"CCA Archive Server")) return TRUE;
            *reinterpret_cast<HWND*>(destination) = candidate;
            return FALSE;
        }, reinterpret_cast<LPARAM>(&hwnd));
        if (!hwnd) throw_hresult(E_HANDLE);
        const auto dpi = GetDpiForWindow(hwnd);
        MONITORINFO monitor{sizeof(monitor)};
        check_bool(GetMonitorInfoW(MonitorFromWindow(hwnd, MONITOR_DEFAULTTONEAREST), &monitor));
        const auto area = monitor.rcWork;
        const int width = (std::min<int>)(MulDiv(900, dpi, 96), area.right - area.left - 24);
        const int height = (std::min<int>)(MulDiv(700, dpi, 96), area.bottom - area.top - 24);
        window.AppWindow().MoveAndResize({
            area.left + (area.right - area.left - width) / 2,
            area.top + (area.bottom - area.top - height) / 2, width, height
        });
        Build();
        startupStage = UiText(L"注册系统托盘", L"Registering tray icon");
        image = LoadIconW(GetModuleHandleW(nullptr), MAKEINTRESOURCEW(1));
        SendMessageW(hwnd, WM_SETICON, ICON_BIG, reinterpret_cast<LPARAM>(image));
        const auto smallIcon = LoadImageW(GetModuleHandleW(nullptr), MAKEINTRESOURCEW(1), IMAGE_ICON,
            GetSystemMetricsForDpi(SM_CXSMICON, dpi), GetSystemMetricsForDpi(SM_CYSMICON, dpi), LR_SHARED);
        if (smallIcon) SendMessageW(hwnd, WM_SETICON, ICON_SMALL, reinterpret_cast<LPARAM>(smallIcon));
        taskbarCreated = RegisterWindowMessageW(L"TaskbarCreated");
        tray = std::make_unique<Tray>(hwnd, image);
        if (SetWindowSubclass(hwnd, Procedure, 1, reinterpret_cast<DWORD_PTR>(this))) {
            trayReady = tray->Register();
        }
        window.AppWindow().Closing([this](auto&&, Microsoft::UI::Windowing::AppWindowClosingEventArgs const& args) {
            if (readyToClose) return;
            args.Cancel(true);
            if (exiting) return;
            if (trayReady) ShowWindow(hwnd, SW_HIDE);
            else window.DispatcherQueue().TryEnqueue([this] { Exit(); });
        });
        timer = window.DispatcherQueue().CreateTimer();
        timer.Interval(std::chrono::seconds(3));
        timer.Tick([this](auto&&, auto&&) { Refresh(true); });
        timer.Start();
        startupStage = UiText(L"显示窗口", L"Showing window");
        window.Activate();
        if (!trayReady) {
            Log(UiText(L"系统托盘不可用", L"System tray unavailable"));
        }
        Load();
    }

    ~MainWindow() {
        if (timer) timer.Stop();
        host.Close();
        if (worker.joinable()) worker.join();
        tray.reset();
    }
};

void StartupError(hstring const& message, HRESULT code) {
    const auto detail = hstring(std::wstring(startupStage) + L"\n" + std::wstring(message));
    wchar_t appData[32768]{};
    if (GetEnvironmentVariableW(L"APPDATA", appData, ARRAYSIZE(appData))) {
        auto directory = std::filesystem::path(appData) / L"CCA";
        std::error_code ignored;
        std::filesystem::create_directories(directory, ignored);
        std::ofstream log(directory / L"winui-startup.log", std::ios::trunc);
        log << "0x" << std::hex << static_cast<unsigned>(code) << ": " << to_string(detail) << '\n';
    }
    MessageBoxW(nullptr, detail.c_str(), L"CCA Archive Server: Startup failed", MB_OK | MB_ICONERROR);
}

int launchResult = 0;

struct CcaApp : ApplicationT<CcaApp, Markup::IXamlMetadataProvider> {
    std::unique_ptr<MainWindow> mainWindow;
    XamlTypeInfo::XamlControlsXamlMetaDataProvider provider{nullptr};
    auto Provider() {
        if (!provider) provider = XamlTypeInfo::XamlControlsXamlMetaDataProvider();
        return provider;
    }
    void OnLaunched(LaunchActivatedEventArgs const&) try {
        startupStage = UiText(L"加载 WinUI 控件资源", L"Loading WinUI resources");
        XamlTypeInfo::XamlControlsXamlMetaDataProvider::Initialize();
        auto resources = Resources();
        if (!resources) {
            resources = ResourceDictionary();
            Resources(resources);
        }
        resources.MergedDictionaries().Append(XamlControlsResources());
        startupStage = UiText(L"初始化主窗口", L"Initializing main window");
        mainWindow = std::make_unique<MainWindow>();
    } catch (hresult_error const& ex) {
        launchResult = 1;
        StartupError(ex.message(), ex.code());
        Exit();
    } catch (std::exception const& ex) {
        launchResult = 1;
        StartupError(to_hstring(ex.what()), E_FAIL);
        Exit();
    }
    Markup::IXamlType GetXamlType(Windows::UI::Xaml::Interop::TypeName const& type) {
        return Provider().GetXamlType(type);
    }
    Markup::IXamlType GetXamlType(hstring const& name) { return Provider().GetXamlType(name); }
    auto GetXmlnsDefinitions() { return Provider().GetXmlnsDefinitions(); }
};

int WINAPI wWinMain(HINSTANCE, HINSTANCE, PWSTR, int) {
    try {
        std::wstring mutexName = L"Local\\CCA-Archive-Server-GUI";
        wchar_t port[16]{};
        if (GetEnvironmentVariableW(L"CCA_GUI_PORT", port, ARRAYSIZE(port)) && wcscmp(port, L"8765"))
            mutexName += std::wstring(L"-") + port;
        Handle instance(CreateMutexW(nullptr, FALSE, mutexName.c_str()));
        const auto existed = GetLastError() == ERROR_ALREADY_EXISTS;
        check_bool(instance.value != nullptr);
        if (existed) {
            MessageBoxW(nullptr, UiText(L"CCA Archive Server 已在运行。请从系统托盘打开。", L"CCA Archive Server is already running. Open it from the system tray."), L"CCA Archive Server", MB_OK | MB_ICONINFORMATION);
            return 1;
        }
        SetCurrentProcessExplicitAppUserModelID(L"CCA.Archive.Server.V2");
        init_apartment(apartment_type::single_threaded);
        Runtime runtime;
        runtime.Load();
        Application app{nullptr};
        Application::Start([&](auto&&) { app = make<CcaApp>(); });
        app = nullptr;
        uninit_apartment();
    } catch (hresult_error const& ex) {
        StartupError(ex.message(), ex.code());
        return 1;
    } catch (std::exception const& ex) {
        StartupError(to_hstring(ex.what()), E_FAIL);
        return 1;
    }
    return launchResult;
}
