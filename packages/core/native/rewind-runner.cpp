#define WIN32_LEAN_AND_MEAN
#define NOMINMAX
#include <windows.h>
#include <memory>
#include <string>
#include <vector>
#include <utility>

namespace {
constexpr DWORD failure = 1;
struct CloseHandle {
    void operator()(HANDLE handle) const noexcept {
        if (handle) ::CloseHandle(handle);
    }
};
using Handle = std::unique_ptr<void, CloseHandle>;

DWORD guardRewindDirectory(const std::wstring& directory) {
    // Pin each directory component against replacement. No program, console,or filesystem mutation is accepted in this mode.
    if (directory.size() < 3 || directory.size() > 32700 ||
        !((directory[0] >= L'A' && directory[0] <= L'Z') || (directory[0] >= L'a' && directory[0] <= L'z')) ||
        directory[1] != L':' || directory[2] != L'\\') return failure;
    std::vector<Handle> guards;
    auto hold = [&guards](const std::wstring& component) {
        const std::wstring extended = L"\\\\?\\" + component;
        HANDLE raw = CreateFileW(extended.c_str(), FILE_READ_ATTRIBUTES, FILE_SHARE_READ | FILE_SHARE_WRITE, nullptr,
                                 OPEN_EXISTING, FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT, nullptr);
        if (raw == INVALID_HANDLE_VALUE) return false;
        Handle handle(raw);
        BY_HANDLE_FILE_INFORMATION info{};
        if (!GetFileInformationByHandle(handle.get(), &info) || !(info.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) ||
            (info.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT)) return false;
        guards.push_back(std::move(handle));
        return true;
    };
    if (!hold(directory.substr(0, 3))) return failure;
    std::size_t start = 3;
    while (start < directory.size()) {
        const auto boundary = directory.find(L'\\', start);
        const auto end = boundary == std::wstring::npos ? directory.size() : boundary;
        const auto segment = directory.substr(start, end - start);
        if (segment.empty() || segment == L"." || segment == L".." ||
            segment.find_first_of(L":/\"<>|?*") != std::wstring::npos || segment.back() == L'.' || segment.back() == L' ' ||
            !hold(directory.substr(0, end))) return failure;
        start = end + 1;
    }
    const char ready[] = "PI_PA_R5_GUARD\n";
    DWORD bytes = 0;
    const DWORD readySize = static_cast<DWORD>(sizeof(ready) - 1);
    if (!WriteFile(GetStdHandle(STD_OUTPUT_HANDLE), ready, readySize, &bytes, nullptr) || bytes != readySize) return failure;
    char ignored = 0;
    if (ReadFile(GetStdHandle(STD_INPUT_HANDLE), &ignored, 1, &bytes, nullptr) && bytes != 0) return failure;
    return 0;
}

bool rewindSecurityDescriptor(const wchar_t* name, std::vector<unsigned char>& output) {
    const std::wstring path(name);
    if (path.size() < 4 || path.size() > 32700 ||
        !((path[0] >= L'A' && path[0] <= L'Z') || (path[0] >= L'a' && path[0] <= L'z')) ||
        path[1] != L':' || path[2] != L'\\') return false;
    const auto extended = L"\\\\?\\" + path;
    HANDLE raw = CreateFileW(extended.c_str(), READ_CONTROL | FILE_READ_ATTRIBUTES,
                             FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, nullptr,
                             OPEN_EXISTING, FILE_FLAG_OPEN_REPARSE_POINT, nullptr);
    if (raw == INVALID_HANDLE_VALUE) return false;
    Handle file(raw);
    BY_HANDLE_FILE_INFORMATION info{};
    if (!GetFileInformationByHandle(file.get(), &info) ||
        (info.dwFileAttributes & (FILE_ATTRIBUTE_DIRECTORY | FILE_ATTRIBUTE_REPARSE_POINT |
                                 FILE_ATTRIBUTE_ENCRYPTED | FILE_ATTRIBUTE_OFFLINE))) return false;
    // Do not publish a file with different owner, group, permissions or ACL inheritance.
    constexpr SECURITY_INFORMATION fields = OWNER_SECURITY_INFORMATION | GROUP_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION;
    DWORD size = 0;
    (void)GetKernelObjectSecurity(file.get(), fields, nullptr, 0, &size);
    if (size == 0 || size > 65536) return false;
    output.resize(size);
    return GetKernelObjectSecurity(file.get(), fields, output.data(), size, &size) != FALSE;
}
}

int wmain(int argc, wchar_t** argv) {
    if (argc == 4 && std::wstring(argv[1]) == L"--rewind-same-security") {
        std::vector<unsigned char> first;
        std::vector<unsigned char> second;
        return rewindSecurityDescriptor(argv[2], first) && rewindSecurityDescriptor(argv[3], second) && first == second
            ? 0 : static_cast<int>(failure);
    }
    if (argc == 3 && std::wstring(argv[1]) == L"--rewind-guard") return static_cast<int>(guardRewindDirectory(argv[2]));
    return static_cast<int>(failure);
}
