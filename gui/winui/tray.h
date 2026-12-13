#pragma once
#include "language.h"
#include <windows.h>
#include <shellapi.h>

class Tray {
    NOTIFYICONDATAW icon{};
public:
    static constexpr UINT Callback = WM_APP + 1;
    static constexpr UINT Restore = 1, Folder = 2, Viewer = 3, Exit = 4, Server = 5;

    Tray(HWND window, HICON image) {
        icon.cbSize = sizeof(icon);
        icon.hWnd = window;
        icon.uID = 1;
        icon.uFlags = NIF_MESSAGE | NIF_ICON | NIF_TIP | NIF_SHOWTIP;
        icon.uCallbackMessage = Callback;
        icon.hIcon = image;
        wcscpy_s(icon.szTip, L"CCA Archive Server");
    }

    bool Register() {
        if (!Shell_NotifyIconW(NIM_ADD, &icon)) return false;
        icon.uVersion = NOTIFYICON_VERSION_4;
        if (Shell_NotifyIconW(NIM_SETVERSION, &icon)) return true;
        Shell_NotifyIconW(NIM_DELETE, &icon);
        return false;
    }

    ~Tray() { Shell_NotifyIconW(NIM_DELETE, &icon); }

    UINT Menu(POINT point, bool running, bool canToggle, bool canOpenFolder = true) const {
        const auto menu = CreatePopupMenu();
        if (!menu) return 0;
        AppendMenuW(menu, MF_STRING, Restore, UiText(L"打开 CCA Archive Server", L"Open CCA Archive Server"));
        AppendMenuW(menu, MF_STRING | (canToggle ? MF_ENABLED : MF_GRAYED), Server,
            running ? UiText(L"停止服务", L"Stop service") : UiText(L"启动服务", L"Start service"));
        AppendMenuW(menu, MF_STRING | (canOpenFolder ? MF_ENABLED : MF_GRAYED), Folder, UiText(L"打开归档文件夹", L"Open folder"));
        AppendMenuW(menu, MF_STRING | (running ? MF_ENABLED : MF_GRAYED), Viewer, UiText(L"打开查看器", L"Open viewer"));
        AppendMenuW(menu, MF_SEPARATOR, 0, nullptr);
        AppendMenuW(menu, MF_STRING, Exit, UiText(L"退出", L"Exit"));
        SetMenuDefaultItem(menu, Restore, FALSE);
        SetForegroundWindow(icon.hWnd);
        const auto command = TrackPopupMenu(menu, TPM_RETURNCMD | TPM_RIGHTBUTTON,
            point.x, point.y, 0, icon.hWnd, nullptr);
        PostMessageW(icon.hWnd, WM_NULL, 0, 0);
        DestroyMenu(menu);
        return command;
    }
};
