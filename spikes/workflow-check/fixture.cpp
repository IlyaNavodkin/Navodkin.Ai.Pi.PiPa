#define WIN32_LEAN_AND_MEAN
#include <windows.h>

#include <array>
#include <cstdio>
#include <cwchar>
#include <string>
#include <utility>

namespace {
bool write(HANDLE handle, const char* bytes, DWORD size) {
    while (size) {
        DWORD written = 0;
        if (!WriteFile(handle, bytes, size, &written, nullptr) || !written) return false;
        size -= written;
        bytes += written;
    }
    return true;
}

bool marker(const wchar_t* name) {
    FILE* file = nullptr;
    if (_wfopen_s(&file, name, L"wb") != 0) return false;
    const bool success = std::fprintf(file, "%lu\n", GetCurrentProcessId()) > 0;
    return std::fclose(file) == 0 && success;
}

int echo(int argc, wchar_t** argv) {
    HANDLE out = GetStdHandle(STD_OUTPUT_HANDLE);
    for (int i = 2; i < argc; ++i) {
        const int chars = static_cast<int>(std::wcslen(argv[i]));
        if (chars) {
            const int size = WideCharToMultiByte(CP_UTF8, WC_ERR_INVALID_CHARS, argv[i], chars, nullptr, 0, nullptr, nullptr);
            if (size <= 0) return 90;
            std::string utf8(static_cast<std::size_t>(size), '\0');
            if (WideCharToMultiByte(CP_UTF8, WC_ERR_INVALID_CHARS, argv[i], chars, utf8.data(), size, nullptr, nullptr) != size ||
                !write(out, utf8.data(), static_cast<DWORD>(size))) return 91;
        }
        if (!write(out, "\n", 1)) return 92;
    }
    if (!write(GetStdHandle(STD_ERROR_HANDLE), "fixture stderr\n", 15)) return 93;
    return 23;
}

int flood(char outputByte) {
    std::array<wchar_t, 4> secret{};
    if (GetEnvironmentVariableW(L"PIPA_WORKFLOW_TRANSPORT_FIXTURE_SECRET", secret.data(),
                                static_cast<DWORD>(secret.size()))) return 89;
    std::array<char, 16384> block{};
    for (const auto& stream : {std::pair{STD_OUTPUT_HANDLE, outputByte}, std::pair{STD_ERROR_HANDLE, 'E'}}) {
        block.fill(stream.second);
        for (int i = 0; i < 16; ++i) {
            if (!write(GetStdHandle(stream.first), block.data(), static_cast<DWORD>(block.size()))) return 94;
        }
    }
    return 0;
}

int tree(bool stay) {
    if (!marker(L"parent.pid")) return 95;
    std::array<wchar_t, 32768> path{};
    const DWORD size = GetModuleFileNameW(nullptr, path.data(), static_cast<DWORD>(path.size()));
    if (size == 0 || size >= path.size()) return 96;
    std::wstring command = L"\"" + std::wstring(path.data()) + L"\" descendant";
    STARTUPINFOW startup{};
    startup.cb = sizeof(startup);
    PROCESS_INFORMATION process{};
    if (!CreateProcessW(path.data(), command.data(), nullptr, nullptr, FALSE, CREATE_NO_WINDOW,
                        nullptr, nullptr, &startup, &process)) return 97;
    CloseHandle(process.hThread);
    CloseHandle(process.hProcess);
    if (stay) Sleep(INFINITE);
    return 0;
}
}  // namespace

int wmain(int argc, wchar_t** argv) {
    if (argc < 2) return 99;
    if (std::wcscmp(argv[1], L"echo") == 0) return echo(argc, argv);
    if (std::wcscmp(argv[1], L"echo-cwd") == 0 && marker(L"cwd.pid")) return echo(argc, argv);
    if (std::wcscmp(argv[1], L"flood") == 0) return flood('O');
    if (std::wcscmp(argv[1], L"flood-invalid") == 0) return flood(static_cast<char>(0xff));
    if (std::wcscmp(argv[1], L"write") == 0 && marker(L"run.pid")) return 0;
    if (std::wcscmp(argv[1], L"wait") == 0 && marker(L"wait.pid")) Sleep(INFINITE);
    if (std::wcscmp(argv[1], L"tree") == 0) return tree(true);
    if (std::wcscmp(argv[1], L"tree-exit") == 0) return tree(false);
    if (std::wcscmp(argv[1], L"descendant") == 0 && marker(L"descendant.pid")) Sleep(INFINITE);
    return 100;
}
