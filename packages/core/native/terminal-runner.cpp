#define WIN32_LEAN_AND_MEAN
#define NOMINMAX
#include <windows.h>

#include <array>
#include <atomic>
#include <cstdint>
#include <memory>
#include <string>
#include <vector>
#include <utility>

namespace {
constexpr DWORD maxInputBytes = 64 * 1024;
constexpr SHORT maxDimension = 512;
constexpr DWORD failure = 1;
constexpr DWORD invalidFrame = 2;
constexpr DWORD cleanupFailure = 3;

struct SetupFailure {};

void check(bool success) {
    if (!success) throw SetupFailure{};
}

struct CloseHandle {
    void operator()(HANDLE handle) const noexcept {
        if (handle) ::CloseHandle(handle);
    }
};
using Handle = std::unique_ptr<void, CloseHandle>;

struct Pipe {
    Handle read;
    Handle write;
};

Pipe makePipe() {
    HANDLE read = nullptr;
    HANDLE write = nullptr;
    check(CreatePipe(&read, &write, nullptr, 0));
    return {Handle(read), Handle(write)};
}

class Attributes {
public:
    Attributes() {
        SIZE_T bytes = 0;
        InitializeProcThreadAttributeList(nullptr, 2, 0, &bytes);
        check(bytes != 0);
        storage_.resize(bytes);
        check(InitializeProcThreadAttributeList(get(), 2, 0, &bytes));
    }
    ~Attributes() { DeleteProcThreadAttributeList(get()); }
    Attributes(const Attributes&) = delete;
    Attributes& operator=(const Attributes&) = delete;

    LPPROC_THREAD_ATTRIBUTE_LIST get() {
        return reinterpret_cast<LPPROC_THREAD_ATTRIBUTE_LIST>(storage_.data());
    }

    void set(DWORD_PTR attribute, void* value, SIZE_T bytes) {
        check(UpdateProcThreadAttribute(get(), 0, attribute, value, bytes, nullptr, nullptr));
    }

private:
    std::vector<unsigned char> storage_;
};

SHORT dimension(const wchar_t* text) {
    unsigned value = 0;
    for (const wchar_t* current = text; *current; ++current) {
        if (*current < L'0' || *current > L'9') return 0;
        value = value * 10 + static_cast<unsigned>(*current - L'0');
        if (value > maxDimension) return 0;
    }
    return static_cast<SHORT>(value);
}

std::wstring shellPath() {
    std::array<wchar_t, MAX_PATH> system{};
    const UINT length = GetSystemDirectoryW(system.data(), static_cast<UINT>(system.size()));
    check(length != 0 && length < system.size());
    return std::wstring(system.data(), length) + L"\\WindowsPowerShell\\v1.0\\powershell.exe";
}

std::wstring shellCommand(const std::wstring& executable) {
    // Load only a system copy of PSReadLine, then keep command history in this terminal's memory.
    constexpr wchar_t bootstrap[] =
        L"$readLine = Get-Module -ListAvailable -ErrorAction SilentlyContinue -Name "
        LR"ps(@(($PSHOME + '\Modules\PSReadLine'), ([Environment]::GetFolderPath('ProgramFiles') + '\WindowsPowerShell\Modules\PSReadLine')))ps"
        L" | Select-Object -First 1; if ($readLine) { Import-Module $readLine.Path -ErrorAction SilentlyContinue; "
        L"if (Get-Module PSReadLine) { PSReadLine\\Set-PSReadLineOption -HistorySaveStyle SaveNothing } }";
    return L"\"" + executable + L"\" -NoLogo -NoProfile -NoExit -Command \"" + bootstrap + L"\"";
}

bool validSize(std::uint32_t cols, std::uint32_t rows) {
    return cols > 0 && cols <= maxDimension && rows > 0 && rows <= maxDimension;
}

bool writeAll(HANDLE to, const void* data, DWORD count) {
    const auto* bytes = static_cast<const BYTE*>(data);
    while (count != 0) {
        DWORD written = 0;
        if (!WriteFile(to, bytes, count, &written, nullptr) || written == 0) return false;
        bytes += written;
        count -= written;
    }
    return true;
}

enum class Read { complete, end, failed };

Read readExact(HANDLE from, BYTE* bytes, DWORD count) {
    DWORD total = 0;
    while (total < count) {
        DWORD read = 0;
        if (!ReadFile(from, bytes + total, count - total, &read, nullptr)) {
            const DWORD error = GetLastError();
            if (error != ERROR_BROKEN_PIPE && error != ERROR_HANDLE_EOF && error != ERROR_NO_DATA) return Read::failed;
        }
        if (read == 0) return total == 0 ? Read::end : Read::failed;
        total += read;
    }
    return Read::complete;
}

std::uint32_t readLength(const BYTE* bytes) {
    return std::uint32_t{bytes[0]} | (std::uint32_t{bytes[1]} << 8) |
        (std::uint32_t{bytes[2]} << 16) | (std::uint32_t{bytes[3]} << 24);
}

std::uint32_t readDimension(const BYTE* bytes) {
    return std::uint32_t{bytes[0]} | (std::uint32_t{bytes[1]} << 8);
}

// Each worker has its own synchronous pipe. The supervisor never blocks on terminal input or output.
class Terminal {
public:
    DWORD run(COORD size) {
        DWORD status = failure;
        try {
            start(size);
            const std::array<HANDLE, 2> waitFor = {shell_.get(), stopEvent_.get()};
            switch (WaitForMultipleObjects(static_cast<DWORD>(waitFor.size()), waitFor.data(), FALSE, INFINITE)) {
                case WAIT_OBJECT_0:
                    check(GetExitCodeProcess(shell_.get(), &status));
                    break;
                case WAIT_OBJECT_0 + 1:
                    status = requestedStatus_.load();
                    break;
            }
        } catch (...) {
            status = failure;
        }
        shutdown();
        return status;
    }

private:
    HANDLE fromHost_ = GetStdHandle(STD_INPUT_HANDLE);
    HANDLE toHost_ = GetStdHandle(STD_OUTPUT_HANDLE);
    HANDLE control_ = GetStdHandle(STD_ERROR_HANDLE);
    Handle stopEvent_;
    Handle job_;
    Handle shell_;
    Handle input_;
    Handle output_;
    Handle inputThread_;
    Handle outputThread_;
    HPCON console_ = nullptr;
    std::atomic<DWORD> requestedStatus_{STILL_ACTIVE};
    std::atomic<bool> stopInput_{false};
    std::atomic<bool> stopOutput_{false};

    void start(COORD size) {
        check(GetFileType(fromHost_) == FILE_TYPE_PIPE && GetFileType(toHost_) == FILE_TYPE_PIPE &&
            GetFileType(control_) == FILE_TYPE_PIPE);
        // Keep the host pipes private. PowerShell must get its standard handles from ConPTY.
        check(SetHandleInformation(fromHost_, HANDLE_FLAG_INHERIT, 0) &&
            SetHandleInformation(toHost_, HANDLE_FLAG_INHERIT, 0) &&
            SetHandleInformation(control_, HANDLE_FLAG_INHERIT, 0));
        check(SetStdHandle(STD_INPUT_HANDLE, nullptr) && SetStdHandle(STD_OUTPUT_HANDLE, nullptr) &&
            SetStdHandle(STD_ERROR_HANDLE, nullptr));
        const auto executable = shellPath();
        auto command = shellCommand(executable);
        stopEvent_.reset(CreateEventW(nullptr, TRUE, FALSE, nullptr));
        job_.reset(CreateJobObjectW(nullptr, nullptr));
        check(stopEvent_ && job_);
        JOBOBJECT_EXTENDED_LIMIT_INFORMATION limits{};
        limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        check(SetInformationJobObject(job_.get(), JobObjectExtendedLimitInformation, &limits, sizeof(limits)));

        auto in = makePipe();
        auto out = makePipe();
        check(SUCCEEDED(CreatePseudoConsole(size, in.read.get(), out.write.get(), 0, &console_)));
        // ConPTY can leave an inherited Ctrl+C ignore flag on the caller.
        check(SetConsoleCtrlHandler(nullptr, FALSE));
        input_ = std::move(in.write);
        output_ = std::move(out.read);

        outputThread_.reset(CreateThread(nullptr, 0, &outputEntry, this, 0, nullptr));
        check(static_cast<bool>(outputThread_));

        Attributes attributes;
        HANDLE job = job_.get();
        attributes.set(PROC_THREAD_ATTRIBUTE_JOB_LIST, &job, sizeof(job));
        attributes.set(PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE, console_, sizeof(console_));
        STARTUPINFOEXW startup{};
        startup.StartupInfo.cb = sizeof(startup);
        startup.lpAttributeList = attributes.get();
        PROCESS_INFORMATION process{};
        check(CreateProcessW(executable.c_str(), command.data(), nullptr, nullptr, FALSE,
            EXTENDED_STARTUPINFO_PRESENT | CREATE_SUSPENDED, nullptr, nullptr, &startup.StartupInfo, &process));
        in.read.reset();
        out.write.reset();
        shell_.reset(process.hProcess);
        const Handle initialThread(process.hThread);
        inputThread_.reset(CreateThread(nullptr, 0, &inputEntry, this, 0, nullptr));
        check(static_cast<bool>(inputThread_));
        check(ResumeThread(initialThread.get()) != DWORD(-1));
        check(writeAll(control_, "READY\n", 6));
    }

    void requestStop(DWORD status) {
        DWORD expected = STILL_ACTIVE;
        if (requestedStatus_.compare_exchange_strong(expected, status)) SetEvent(stopEvent_.get());
    }

    DWORD inputLoop() {
        std::array<BYTE, 5> header{};
        std::array<BYTE, maxInputBytes> payload{};
        while (!stopInput_.load()) {
            switch (readExact(fromHost_, header.data(), static_cast<DWORD>(header.size()))) {
                case Read::end: return 0;
                case Read::failed: return invalidFrame;
                case Read::complete: break;
            }
            if (stopInput_.load()) return 0;
            const auto length = readLength(header.data() + 1);
            switch (header[0]) {
                case 'Q': return length == 0 ? 0 : invalidFrame;
                case 'I':
                    if (length > maxInputBytes || readExact(fromHost_, payload.data(), length) != Read::complete) return invalidFrame;
                    if (stopInput_.load()) return 0;
                    if (!writeAll(input_.get(), payload.data(), length)) return failure;
                    break;
                case 'R': {
                    if (length != 4 || readExact(fromHost_, payload.data(), length) != Read::complete) return invalidFrame;
                    if (stopInput_.load()) return 0;
                    const auto cols = readDimension(payload.data());
                    const auto rows = readDimension(payload.data() + 2);
                    if (!validSize(cols, rows)) return invalidFrame;
                    if (FAILED(ResizePseudoConsole(console_, {static_cast<SHORT>(cols), static_cast<SHORT>(rows)}))) return failure;
                    break;
                }
                default: return invalidFrame;
            }
        }
        return 0;
    }

    void outputLoop() {
        std::array<BYTE, 8192> bytes{};
        while (!stopOutput_.load()) {
            DWORD count = 0;
            if (!ReadFile(output_.get(), bytes.data(), static_cast<DWORD>(bytes.size()), &count, nullptr) || count == 0) return;
            if (stopOutput_.load()) return;
            if (!writeAll(toHost_, bytes.data(), count)) {
                requestStop(failure);
                return;
            }
        }
    }

    static DWORD WINAPI inputEntry(void* context) {
        auto& self = *static_cast<Terminal*>(context);
        self.requestStop(self.inputLoop());
        return 0;
    }

    static DWORD WINAPI outputEntry(void* context) {
        static_cast<Terminal*>(context)->outputLoop();
        return 0;
    }

    static DWORD WINAPI closeEntry(void* console) {
        ClosePseudoConsole(console);
        return 0;
    }

    static bool stopped(HANDLE thread) {
        if (!thread) return true;
        const ULONGLONG deadline = GetTickCount64() + 400;
        do {
            CancelSynchronousIo(thread);
            if (WaitForSingleObject(thread, 10) == WAIT_OBJECT_0) return true;
        } while (GetTickCount64() < deadline);
        return false;
    }

    [[noreturn]] static void abandon() {
        TerminateProcess(GetCurrentProcess(), cleanupFailure);
        ExitProcess(cleanupFailure);
    }

    void shutdown() {
        // Closing the last private Job handle stops the shell and any children even if teardown stalls.
        job_.reset();
        stopInput_.store(true);
        if (!stopped(inputThread_.get())) abandon();
        input_.reset();
        if (!console_) return;

        // Windows releases pending output during ClosePseudoConsole. Keep draining on a separate thread
        // and give the host a bounded chance to receive the last bytes before dropping backpressure.
        if (!outputThread_ || WaitForSingleObject(outputThread_.get(), 0) == WAIT_OBJECT_0) output_.reset();
        const Handle closer(CreateThread(nullptr, 0, &closeEntry, console_, 0, nullptr));
        if (!closer) abandon();
        if (WaitForSingleObject(closer.get(), 750) != WAIT_OBJECT_0 ||
            (outputThread_ && WaitForSingleObject(outputThread_.get(), 500) != WAIT_OBJECT_0)) {
            stopOutput_.store(true);
            if (!stopped(outputThread_.get())) abandon();
            output_.reset();
            if (WaitForSingleObject(closer.get(), 500) != WAIT_OBJECT_0) abandon();
        }
    }
};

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
    if (argc != 3) return static_cast<int>(failure);
    const SHORT cols = dimension(argv[1]);
    const SHORT rows = dimension(argv[2]);
    if (!validSize(static_cast<std::uint32_t>(cols), static_cast<std::uint32_t>(rows))) return static_cast<int>(failure);
    return static_cast<int>(Terminal{}.run({cols, rows}));
}
