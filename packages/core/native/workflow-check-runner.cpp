#define WIN32_LEAN_AND_MEAN
#define NOMINMAX
#include <windows.h>
#include <bcrypt.h>

#include <algorithm>
#include <array>
#include <cstdio>
#include <cwchar>
#include <memory>
#include <optional>
#include <string>
#include <vector>

namespace {
constexpr DWORD capturedLimit = 64 * 1024;
constexpr DWORD drainBudget = 64 * 1024;
constexpr ULONGLONG cleanupLimitMs = 1500;
constexpr LONGLONG maxImageBytes = 512LL * 1024 * 1024;

struct WinError { DWORD code; };
struct Blocked { const char* reason; const char* phase = "configuration"; DWORD code = 0; };

void check(bool success) {
    if (!success) throw WinError{GetLastError()};
}

struct CloseHandle {
    void operator()(HANDLE handle) const noexcept {
        if (handle && handle != INVALID_HANDLE_VALUE) ::CloseHandle(handle);
    }
};
using Handle = std::unique_ptr<void, CloseHandle>;

struct Pipe {
    Handle read;
    Handle write;
};

Pipe makePipe(SECURITY_ATTRIBUTES& rights) {
    HANDLE read = nullptr;
    HANDLE write = nullptr;
    check(CreatePipe(&read, &write, &rights, 0));
    Pipe pipe{Handle(read), Handle(write)};
    check(SetHandleInformation(read, HANDLE_FLAG_INHERIT, 0));
    return pipe;
}

class Attributes {
public:
    Attributes() {
        SIZE_T bytes = 0;
        InitializeProcThreadAttributeList(nullptr, 2, 0, &bytes);
        if (!bytes) throw WinError{GetLastError()};
        data_.resize(bytes);
        check(InitializeProcThreadAttributeList(get(), 2, 0, &bytes));
    }
    ~Attributes() { DeleteProcThreadAttributeList(get()); }
    Attributes(const Attributes&) = delete;
    Attributes& operator=(const Attributes&) = delete;

    LPPROC_THREAD_ATTRIBUTE_LIST get() {
        return reinterpret_cast<LPPROC_THREAD_ATTRIBUTE_LIST>(data_.data());
    }

    template <std::size_t count>
    void set(DWORD_PTR attribute, std::array<HANDLE, count>& handles) {
        check(UpdateProcThreadAttribute(get(), 0, attribute, handles.data(), sizeof(handles), nullptr, nullptr));
    }

private:
    std::vector<unsigned char> data_;
};

std::wstring quote(const wchar_t* argument) {
    std::wstring result = L"\"";
    std::size_t slashes = 0;
    for (const wchar_t* cursor = argument; *cursor; ++cursor) {
        if (*cursor == L'\\') {
            ++slashes;
        } else {
            if (*cursor == L'"') result.append(slashes * 2 + 1, L'\\');
            else result.append(slashes, L'\\');
            result += *cursor;
            slashes = 0;
        }
    }
    result.append(slashes * 2, L'\\');
    result += L'"';
    return result;
}

bool localExecutable(const std::wstring& path) {
    if (path.size() < 7 || path[1] != L':' || (path[2] != L'\\' && path[2] != L'/')) return false;
    const wchar_t drive = path[0];
    return ((drive >= L'A' && drive <= L'Z') || (drive >= L'a' && drive <= L'z')) &&
           _wcsicmp(path.c_str() + path.size() - 4, L".exe") == 0;
}

bool samePath(const std::wstring& a, const std::wstring& b) {
    return CompareStringOrdinal(a.c_str(), static_cast<int>(a.size()),
                                b.c_str(), static_cast<int>(b.size()), TRUE) == CSTR_EQUAL;
}

std::wstring localPath(const wchar_t* input) {
    std::wstring path(input);
    std::replace(path.begin(), path.end(), L'/', L'\\');
    if (path.size() < 3 || path.size() > 4096 || path[1] != L':' || path[2] != L'\\' ||
        !((path[0] >= L'A' && path[0] <= L'Z') || (path[0] >= L'a' && path[0] <= L'z'))) {
        throw Blocked{"invalid_configuration"};
    }
    for (std::size_t start = 3; start < path.size();) {
        const std::size_t next = path.find(L'\\', start);
        const std::size_t end = next == std::wstring::npos ? path.size() : next;
        if (start == end || path[end - 1] == L'.' || path[end - 1] == L' ' ||
            std::any_of(path.begin() + start, path.begin() + end, [](wchar_t ch) {
                return ch < 32 || std::wcschr(L"<>:\"|?*", ch) != nullptr;
            })) throw Blocked{"invalid_configuration"};
        start = end + 1;
    }
    if (path.size() > 3 && path.back() == L'\\') throw Blocked{"invalid_configuration"};
    return path;
}

std::wstring finalPath(HANDLE file, DWORD flags) {
    const DWORD needed = GetFinalPathNameByHandleW(file, nullptr, 0, flags);
    if (!needed || needed > 32767) throw Blocked{"identity_changed", "path_size", GetLastError()};
    std::wstring path(needed, L'\0');
    const DWORD length = GetFinalPathNameByHandleW(file, path.data(), needed, flags);
    if (!length || length >= needed) throw Blocked{"identity_changed", "path_read", GetLastError()};
    path.resize(length);
    return path;
}

Handle lockComponent(const std::wstring& path, bool directory, bool root) {
    const DWORD access = directory ? FILE_READ_ATTRIBUTES : GENERIC_READ;
    const DWORD sharing = FILE_SHARE_READ | (directory ? FILE_SHARE_WRITE : 0) | (root ? FILE_SHARE_DELETE : 0);
    const DWORD flags = FILE_FLAG_OPEN_REPARSE_POINT | (directory ? FILE_FLAG_BACKUP_SEMANTICS : FILE_FLAG_SEQUENTIAL_SCAN);
    Handle file(CreateFileW(path.c_str(), access, sharing, nullptr, OPEN_EXISTING, flags, nullptr));
    if (!file || file.get() == INVALID_HANDLE_VALUE || GetFileType(file.get()) != FILE_TYPE_DISK) {
        throw Blocked{"identity_changed", root ? "root_open" : directory ? "directory_open" : "image_open", GetLastError()};
    }
    FILE_ATTRIBUTE_TAG_INFO info{};
    if (!GetFileInformationByHandleEx(file.get(), FileAttributeTagInfo, &info, sizeof(info)) ||
        (info.FileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) ||
        ((info.FileAttributes & FILE_ATTRIBUTE_DIRECTORY) != 0) != directory) {
        throw Blocked{"identity_changed", directory ? "directory_attribute" : "image_attribute", GetLastError()};
    }
    return file;
}

struct LockedPath {
    std::wstring physical;
    std::wstring native;
    std::vector<Handle> components;

    HANDLE leaf() const { return components.back().get(); }
};

LockedPath lockPath(const std::wstring& path, bool directory) {
    const std::wstring extended = L"\\\\?\\" + path;
    auto volume = lockComponent(path.substr(0, 3), true, true);
    std::wstring physical = finalPath(volume.get(), VOLUME_NAME_GUID);
    std::wstring native = finalPath(volume.get(), VOLUME_NAME_NT);
    if (!physical.starts_with(L"\\\\?\\Volume{") || !native.starts_with(L"\\Device\\")) {
        throw Blocked{"identity_changed", "volume"};
    }
    if (physical.back() != L'\\') physical += L'\\';
    if (native.back() != L'\\') native += L'\\';
    LockedPath locked{std::move(physical), std::move(native), {}};
    locked.components.push_back(std::move(volume));
    for (std::size_t start = 3; start < path.size();) {
        const std::size_t next = path.find(L'\\', start);
        const std::size_t end = next == std::wstring::npos ? path.size() : next;
        locked.physical.append(path, start, end - start);
        locked.native.append(path, start, end - start);
        locked.components.push_back(lockComponent(locked.physical, directory || end < path.size(), false));
        if (!samePath(finalPath(locked.leaf(), VOLUME_NAME_NT), locked.native)) {
            throw Blocked{"identity_changed", "path_component"};
        }
        if (end < path.size()) {
            locked.physical += L'\\';
            locked.native += L'\\';
        }
        start = end + 1;
    }
    if (!samePath(finalPath(locked.leaf(), VOLUME_NAME_DOS), extended) ||
        !samePath(finalPath(locked.leaf(), VOLUME_NAME_NT), locked.native) ||
        !samePath(finalPath(locked.leaf(), VOLUME_NAME_GUID), locked.physical)) {
        throw Blocked{"identity_changed", directory ? "directory_identity" : "image_identity"};
    }
    return locked;
}

bool sameFile(HANDLE left, HANDLE right) {
    FILE_ID_INFO a{};
    FILE_ID_INFO b{};
    check(GetFileInformationByHandleEx(left, FileIdInfo, &a, sizeof(a)));
    check(GetFileInformationByHandleEx(right, FileIdInfo, &b, sizeof(b)));
    return a.VolumeSerialNumber == b.VolumeSerialNumber &&
        std::equal(std::begin(a.FileId.Identifier), std::end(a.FileId.Identifier), std::begin(b.FileId.Identifier));
}

void verifyDosAlias(const std::wstring& path, const LockedPath& locked, bool directory) {
    const auto alias = lockComponent(L"\\\\?\\" + path, directory, path.size() == 3);
    if (!sameFile(alias.get(), locked.leaf()) || !samePath(finalPath(alias.get(), VOLUME_NAME_NT), locked.native)) {
        throw Blocked{"identity_changed", directory ? "directory_alias" : "image_alias"};
    }
}

bool matchesLoadedImage(HANDLE process, const std::wstring& expected) {
    std::wstring image(32768, L'\0');
    DWORD size = static_cast<DWORD>(image.size());
    check(QueryFullProcessImageNameW(process, PROCESS_NAME_NATIVE, image.data(), &size));
    image.resize(size);
    return samePath(image, expected);
}

bool pipeClosed(DWORD error) {
    return error == ERROR_BROKEN_PIPE || error == ERROR_PIPE_NOT_CONNECTED || error == ERROR_NO_DATA;
}

const char* controllerState(HANDLE control) {
    DWORD available = 0;
    if (!PeekNamedPipe(control, nullptr, 0, nullptr, &available, nullptr)) return "controller_lost";
    if (available == 0) return nullptr;
    char command = 0;
    DWORD count = 0;
    if (!ReadFile(control, &command, 1, &count, nullptr) || count != 1) return "controller_lost";
    return command == 'C' ? "cancelled" : "controller_lost";
}

void requireController(HANDLE control) {
    if (GetFileType(control) != FILE_TYPE_PIPE || controllerState(control)) throw Blocked{"cancelled_before_start"};
}

void checkCrypto(NTSTATUS status) {
    if (status < 0) throw WinError{static_cast<DWORD>(status)};
}

struct CloseAlgorithm {
    void operator()(BCRYPT_ALG_HANDLE handle) const noexcept { BCryptCloseAlgorithmProvider(handle, 0); }
};

struct CloseHash {
    void operator()(BCRYPT_HASH_HANDLE handle) const noexcept { BCryptDestroyHash(handle); }
};

struct Capture {
    std::vector<unsigned char> bytes;
    bool truncated = false;

    void drain(HANDLE input, DWORD budget = drainBudget) {
        std::array<unsigned char, 8192> block{};
        while (budget > 0) {
            DWORD available = 0;
            if (!PeekNamedPipe(input, nullptr, 0, nullptr, &available, nullptr)) {
                const DWORD error = GetLastError();
                if (pipeClosed(error)) return;
                throw WinError{error};
            }
            if (available == 0) return;
            DWORD count = 0;
            const DWORD requested = std::min({available, budget, static_cast<DWORD>(block.size())});
            if (!ReadFile(input, block.data(), requested, &count, nullptr)) {
                const DWORD error = GetLastError();
                if (pipeClosed(error)) return;
                throw WinError{error};
            }
            if (count == 0) return;
            const std::size_t kept = std::min<std::size_t>(count, capturedLimit - bytes.size());
            bytes.insert(bytes.end(), block.begin(), block.begin() + kept);
            truncated = truncated || kept < count;
            budget -= count;
        }
    }
};

template <typename Bytes>
std::string hex(const Bytes& bytes) {
    const char digits[] = "0123456789abcdef";
    std::string result;
    result.reserve(bytes.size() * 2);
    for (unsigned char byte : bytes) {
        result += digits[byte >> 4];
        result += digits[byte & 0x0F];
    }
    return result;
}

std::string hashImage(HANDLE image, HANDLE control) {
    LARGE_INTEGER size{};
    check(GetFileSizeEx(image, &size));
    if (size.QuadPart <= 0 || size.QuadPart > maxImageBytes) throw Blocked{"invalid_configuration"};
    BCRYPT_ALG_HANDLE algorithmHandle = nullptr;
    checkCrypto(BCryptOpenAlgorithmProvider(&algorithmHandle, BCRYPT_SHA256_ALGORITHM, nullptr, 0));
    std::unique_ptr<void, CloseAlgorithm> algorithm(algorithmHandle);
    BCRYPT_HASH_HANDLE hashHandle = nullptr;
    checkCrypto(BCryptCreateHash(algorithm.get(), &hashHandle, nullptr, 0, nullptr, 0, 0));
    std::unique_ptr<void, CloseHash> hash(hashHandle);
    std::array<unsigned char, 64 * 1024> bytes{};
    LONGLONG total = 0;
    for (;;) {
        requireController(control);
        DWORD count = 0;
        check(ReadFile(image, bytes.data(), static_cast<DWORD>(bytes.size()), &count, nullptr));
        if (!count) break;
        total += count;
        if (total > size.QuadPart) throw Blocked{"identity_changed"};
        checkCrypto(BCryptHashData(hash.get(), bytes.data(), count, 0));
    }
    if (total != size.QuadPart) throw Blocked{"identity_changed"};
    std::array<unsigned char, 32> digest{};
    checkCrypto(BCryptFinishHash(hash.get(), digest.data(), static_cast<ULONG>(digest.size()), 0));
    return hex(digest);
}

std::wstring childEnvironment() {
    std::array<wchar_t, MAX_PATH> windows{};
    std::array<wchar_t, MAX_PATH> system{};
    const UINT windowsSize = GetWindowsDirectoryW(windows.data(), static_cast<UINT>(windows.size()));
    const UINT systemSize = GetSystemDirectoryW(system.data(), static_cast<UINT>(system.size()));
    if (!windowsSize || windowsSize >= windows.size() || !systemSize || systemSize >= system.size()) {
        throw Blocked{"launch_denied"};
    }
    std::wstring block;
    const auto variable = [&](const wchar_t* name, const wchar_t* value) {
        block += name;
        block += L'=';
        block += value;
        block += L'\0';
    };
    variable(L"PATH", system.data());
    const std::wstring drive(windows.data(), 2);
    variable(L"SystemDrive", drive.c_str());
    variable(L"SystemRoot", windows.data());
    for (const wchar_t* name : {L"TEMP", L"TMP"}) {
        std::array<wchar_t, MAX_PATH> buffer{};
        const DWORD length = GetEnvironmentVariableW(name, buffer.data(), static_cast<DWORD>(buffer.size()));
        if (length && length < buffer.size()) variable(name, buffer.data());
    }
    variable(L"WINDIR", windows.data());
    block += L'\0';
    return block;
}

void printResult(const char* outcome, std::optional<DWORD> exitCode, bool treeExited, DWORD peak,
                 const Capture& out = {}, const Capture& err = {}) {
    const std::string code = exitCode ? std::to_string(*exitCode) : "null";
    std::printf("{\"outcome\":\"%s\",\"exitCode\":%s,\"treeExited\":%s,\"peakProcesses\":%lu,"
                "\"stdoutHex\":\"%s\",\"stderrHex\":\"%s\",\"stdoutTruncated\":%s,\"stderrTruncated\":%s}\n",
                outcome, code.c_str(), treeExited ? "true" : "false", peak,
                hex(out.bytes).c_str(), hex(err.bytes).c_str(), out.truncated ? "true" : "false", err.truncated ? "true" : "false");
}

DWORD activeProcesses(HANDLE job) {
    JOBOBJECT_BASIC_ACCOUNTING_INFORMATION accounting{};
    check(QueryInformationJobObject(job, JobObjectBasicAccountingInformation, &accounting, sizeof(accounting), nullptr));
    return accounting.ActiveProcesses;
}

int run(DWORD timeout, const std::wstring& cwd, const std::wstring& executable, const std::wstring& expectedHash,
        std::wstring command, bool& dispatched) {
    HANDLE control = GetStdHandle(STD_INPUT_HANDLE);
    requireController(control);

    Handle job(CreateJobObjectW(nullptr, nullptr));
    check(static_cast<bool>(job));
    JOBOBJECT_EXTENDED_LIMIT_INFORMATION limits{};
    limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE |
        JOB_OBJECT_LIMIT_ACTIVE_PROCESS | JOB_OBJECT_LIMIT_JOB_MEMORY;
    limits.BasicLimitInformation.ActiveProcessLimit = 32;
    limits.JobMemoryLimit = 1024 * 1024 * 1024;
    check(SetInformationJobObject(job.get(), JobObjectExtendedLimitInformation, &limits, sizeof(limits)));

    SECURITY_ATTRIBUTES inherit{sizeof(inherit), nullptr, TRUE};
    Pipe stdoutPipe = makePipe(inherit);
    Pipe stderrPipe = makePipe(inherit);
    Handle nul(CreateFileW(L"NUL", GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE, &inherit, OPEN_EXISTING, 0, nullptr));
    check(nul && nul.get() != INVALID_HANDLE_VALUE);
    std::array jobs{job.get()};
    std::array handles{nul.get(), stdoutPipe.write.get(), stderrPipe.write.get()};
    Attributes attributes;
    attributes.set(PROC_THREAD_ATTRIBUTE_JOB_LIST, jobs);
    attributes.set(PROC_THREAD_ATTRIBUTE_HANDLE_LIST, handles);
    STARTUPINFOEXW startup{};
    startup.StartupInfo.cb = sizeof(startup);
    startup.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
    startup.StartupInfo.hStdInput = handles[0];
    startup.StartupInfo.hStdOutput = handles[1];
    startup.StartupInfo.hStdError = handles[2];
    startup.lpAttributeList = attributes.get();
    Handle process;
    {
        auto environment = childEnvironment();
        const auto workingDirectory = lockPath(cwd, true);
        const auto image = lockPath(executable, false);
        const std::string hash = hashImage(image.leaf(), control);
        if (expectedHash != std::wstring(hash.begin(), hash.end())) throw Blocked{"identity_changed", "digest"};
        verifyDosAlias(cwd, workingDirectory, true);
        verifyDosAlias(executable, image, false);
        requireController(control);
        PROCESS_INFORMATION processInfo{};
        // The Windows loader and CLR accept canonical DOS paths for the image and working directory.
        if (!CreateProcessW(executable.c_str(), command.data(), nullptr, nullptr, TRUE,
                            EXTENDED_STARTUPINFO_PRESENT | CREATE_SUSPENDED | CREATE_NO_WINDOW | CREATE_UNICODE_ENVIRONMENT,
                            environment.data(), cwd.c_str(), &startup.StartupInfo, &processInfo)) {
            throw Blocked{"launch_denied", "create_process", GetLastError()};
        }
        process.reset(processInfo.hProcess);
        Handle thread(processInfo.hThread);
        if (!matchesLoadedImage(process.get(), image.native)) {
            throw Blocked{"identity_changed", "loaded_identity"};
        }
        verifyDosAlias(cwd, workingDirectory, true);
        verifyDosAlias(executable, image, false);
        BOOL assigned = FALSE;
        if (!IsProcessInJob(process.get(), job.get(), &assigned) || !assigned) {
            TerminateProcess(process.get(), ERROR_ACCESS_DENIED);
            throw WinError{ERROR_ACCESS_DENIED};
        }
        stdoutPipe.write.reset();
        stderrPipe.write.reset();
        nul.reset();
        requireController(control);
        dispatched = true;
        check(ResumeThread(thread.get()) != static_cast<DWORD>(-1));
    }

    Capture out;
    Capture err;
    DWORD peak = 0;
    std::optional<DWORD> exitCode;
    const char* stopReason = nullptr;
    ULONGLONG stopBy = 0;
    const ULONGLONG deadline = GetTickCount64() + timeout;
    for (;;) {
        out.drain(stdoutPipe.read.get());
        err.drain(stderrPipe.read.get());
        if (process && WaitForSingleObject(process.get(), 0) == WAIT_OBJECT_0) {
            DWORD value = 0;
            check(GetExitCodeProcess(process.get(), &value));
            exitCode = value;
            process.reset();
        }
        const DWORD active = activeProcesses(job.get());
        peak = std::max(peak, active);
        if (!active && exitCode) {
            out.drain(stdoutPipe.read.get());
            err.drain(stderrPipe.read.get());
            printResult(stopReason ? stopReason : "exited", stopReason ? std::nullopt : exitCode, true, peak, out, err);
            return 0;
        }

        const ULONGLONG now = GetTickCount64();
        if (!stopReason) {
            stopReason = controllerState(control);
            if (!stopReason && now >= deadline) stopReason = "timed_out";
            if (stopReason) {
                check(TerminateJobObject(job.get(), ERROR_CANCELLED));
                stopBy = now + cleanupLimitMs;
            }
        } else if (now >= stopBy) {
            printResult("unknown", std::nullopt, false, peak, out, err);
            return 1;
        }
        Sleep(5);
    }
}
}  // namespace

int wmain(int argc, wchar_t** argv) {
    bool dispatched = false;
    try {
        if (argc < 2) throw Blocked{"invalid_configuration"};
        if (std::wcscmp(argv[1], L"prepare") == 0) {
            if (argc != 4) throw Blocked{"invalid_configuration"};
            const auto directory = localPath(argv[2]);
            const auto executable = localPath(argv[3]);
            if (!localExecutable(executable)) throw Blocked{"invalid_configuration"};
            HANDLE control = GetStdHandle(STD_INPUT_HANDLE);
            requireController(control);
            const auto cwd = lockPath(directory, true);
            const auto image = lockPath(executable, false);
            const auto hash = hashImage(image.leaf(), control);
            std::printf("{\"outcome\":\"prepared\",\"sha256\":\"%s\"}\n", hash.c_str());
            return 0;
        }
        if (std::wcscmp(argv[1], L"run") != 0 || argc < 6 || argc > 38) throw Blocked{"invalid_configuration"};
        wchar_t* end = nullptr;
        const unsigned long timeout = std::wcstoul(argv[2], &end, 10);
        const auto cwd = localPath(argv[3]);
        const auto executable = localPath(argv[4]);
        const std::wstring expectedHash(argv[5]);
        if (end == argv[2] || *end || timeout < 1 || timeout > 120000 || !localExecutable(executable) ||
            expectedHash.size() != 64 || std::any_of(expectedHash.begin(), expectedHash.end(), [](wchar_t ch) {
                return !((ch >= L'0' && ch <= L'9') || (ch >= L'a' && ch <= L'f'));
            })) throw Blocked{"invalid_configuration"};
        std::wstring command = quote(argv[4]);
        for (int i = 6; i < argc; ++i) command += L" " + quote(argv[i]);
        if (command.size() >= 32767) throw Blocked{"invalid_configuration"};
        return run(timeout, cwd, executable, expectedHash, command, dispatched);
    } catch (const Blocked& error) {
        std::printf("{\"outcome\":\"failed_before_start\",\"reason\":\"%s\",\"phase\":\"%s\",\"win32Error\":%lu}\n",
                    error.reason, error.phase, error.code);
        return 1;
    } catch (const WinError& error) {
        if (dispatched) std::printf("{\"outcome\":\"unknown\",\"win32Error\":%lu}\n", error.code);
        else std::printf("{\"outcome\":\"failed_before_start\",\"reason\":\"launch_denied\",\"win32Error\":%lu}\n", error.code);
        return 1;
    } catch (...) {
        if (dispatched) std::printf("{\"outcome\":\"unknown\"}\n");
        else std::printf("{\"outcome\":\"failed_before_start\",\"reason\":\"launch_denied\"}\n");
        return 1;
    }
}
