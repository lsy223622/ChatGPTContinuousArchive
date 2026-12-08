#pragma once

#include <windows.h>
#include <filesystem>
#include <stdexcept>
#include <string>
#include <utility>
#include <winrt/Windows.Data.Json.h>

struct Handle {
    HANDLE value{};
    Handle() = default;
    explicit Handle(HANDLE handle) : value(handle) {}
    ~Handle() { reset(); }
    Handle(Handle const&) = delete;
    Handle& operator=(Handle const&) = delete;
    void reset() { if (value) CloseHandle(std::exchange(value, nullptr)); }
};

inline std::filesystem::path AppDirectory() {
    std::wstring path(32768, L'\0');
    const auto length = GetModuleFileNameW(nullptr, path.data(), static_cast<DWORD>(path.size()));
    winrt::check_bool(length != 0 && length < path.size());
    path.resize(length);
    return std::filesystem::path(path).parent_path();
}

class HostChannel {
    Handle process, input, output, job;

    void Launch() {
        SECURITY_ATTRIBUTES security{sizeof(security), nullptr, TRUE};
        Handle childInput, childOutput, childErrors, nextInput, nextOutput;
        winrt::check_bool(CreatePipe(&childInput.value, &nextInput.value, &security, 0));
        winrt::check_bool(CreatePipe(&nextOutput.value, &childOutput.value, &security, 0));
        winrt::check_bool(SetHandleInformation(nextInput.value, HANDLE_FLAG_INHERIT, 0));
        winrt::check_bool(SetHandleInformation(nextOutput.value, HANDLE_FLAG_INHERIT, 0));
        const auto errors = CreateFileW(L"NUL", GENERIC_WRITE, FILE_SHARE_READ | FILE_SHARE_WRITE,
            &security, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, nullptr);
        if (errors == INVALID_HANDLE_VALUE) winrt::throw_last_error();
        childErrors.value = errors;
        STARTUPINFOW startup{sizeof(startup)};
        startup.dwFlags = STARTF_USESTDHANDLES;
        startup.hStdInput = childInput.value;
        startup.hStdOutput = childOutput.value;
        startup.hStdError = childErrors.value;
        PROCESS_INFORMATION info{};
        const auto exe = AppDirectory() / L"service" / L"cca-host.exe";
        auto command = L"\"" + exe.wstring() + L"\"";
        winrt::check_bool(CreateProcessW(exe.c_str(), command.data(), nullptr, nullptr, TRUE,
            CREATE_NO_WINDOW, nullptr, nullptr, &startup, &info));
        Handle nextProcess(info.hProcess);
        CloseHandle(info.hThread);
        Handle nextJob(CreateJobObjectW(nullptr, nullptr));
        if (nextJob.value) {
            JOBOBJECT_EXTENDED_LIMIT_INFORMATION limits{};
            limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
            SetInformationJobObject(nextJob.value, JobObjectExtendedLimitInformation, &limits, sizeof(limits));
            AssignProcessToJobObject(nextJob.value, nextProcess.value);
        }
        process.value = std::exchange(nextProcess.value, nullptr);
        input.value = std::exchange(nextInput.value, nullptr);
        output.value = std::exchange(nextOutput.value, nullptr);
        job.value = std::exchange(nextJob.value, nullptr);
    }

public:
    ~HostChannel() { Close(); }

    bool Connected() const {
        return process.value && WaitForSingleObject(process.value, 0) == WAIT_TIMEOUT;
    }

    void Close() {
        // EOF asks the host to drain its renderer and stop the loopback service.
        input.reset();
        output.reset();
        if (process.value) {
            if (WaitForSingleObject(process.value, 10000) == WAIT_TIMEOUT) {
                TerminateProcess(process.value, 1);
                WaitForSingleObject(process.value, 2000);
            }
        }
        process.reset();
        job.reset();
    }

    winrt::Windows::Data::Json::JsonObject Request(
        winrt::Windows::Data::Json::JsonObject const& request) {
        if (!process.value) Launch();
        try {
            const auto line = winrt::to_string(request.Stringify()) + '\n';
            DWORD written{};
            winrt::check_bool(WriteFile(input.value, line.data(), static_cast<DWORD>(line.size()), &written, nullptr));
            if (written != line.size()) throw std::runtime_error("Incomplete archive host request.");
            std::string response;
            while (response.size() < 65536) {
                char buffer[4096];
                DWORD count{};
                winrt::check_bool(ReadFile(output.value, buffer, sizeof(buffer), &count, nullptr));
                if (count == 0) throw std::runtime_error("Archive host closed the pipe unexpectedly.");
                response.append(buffer, count);
                if (response.back() == '\n') {
                    return winrt::Windows::Data::Json::JsonObject::Parse(winrt::to_hstring(response));
                }
            }
            throw std::runtime_error("Archive host response is too large.");
        } catch (...) {
            Close();
            throw;
        }
    }
};
