#include "sandbox.h"

#include <shellapi.h>
#include <shlobj.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <tlhelp32.h>
#include <userenv.h>
#include <wchar.h>

#define COMMAND_CAPACITY 32767
#define LAUNCH_FAILED 125

static void diagnostic(const char *operation, DWORD code)
{
    char message[192];
    int length = snprintf(message, sizeof(message), "cgs-plugin-sandbox: %s (0x%08lX)\n", operation, code);
    DWORD written;
    HANDLE output = GetStdHandle(STD_ERROR_HANDLE);
    if (length > 0 && length < (int)sizeof(message) && output && output != INVALID_HANDLE_VALUE) {
        WriteFile(output, message, (DWORD)length, &written, NULL);
    }
}

static BOOL valid_name(PCWSTR name)
{
    const WCHAR prefix[] = L"cgs.plugin.";
    size_t length = wcslen(name);
    if (length < ARRAYSIZE(prefix) || length > 64 || wcsncmp(name, prefix, ARRAYSIZE(prefix) - 1)) return FALSE;
    for (const WCHAR *p = name + ARRAYSIZE(prefix) - 1; *p; ++p) {
        if (!(*p >= L'a' && *p <= L'z') && !(*p >= L'0' && *p <= L'9') && *p != L'.' && *p != L'-') return FALSE;
    }
    return TRUE;
}

static HANDLE open_parent(void)
{
    HANDLE snapshot = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
    if (snapshot == INVALID_HANDLE_VALUE) return NULL;
    DWORD pid = GetCurrentProcessId(), parent_pid = 0;
    PROCESSENTRY32W entry = {0};
    entry.dwSize = sizeof(entry);
    if (Process32FirstW(snapshot, &entry)) {
        do {
            if (entry.th32ProcessID != pid) continue;
            parent_pid = entry.th32ParentProcessID;
            break;
        } while (Process32NextW(snapshot, &entry));
    }
    CloseHandle(snapshot);
    if (!parent_pid) {
        SetLastError(ERROR_NOT_FOUND);
        return NULL;
    }
    HANDLE parent = OpenProcess(SYNCHRONIZE | PROCESS_QUERY_LIMITED_INFORMATION, FALSE, parent_pid);
    if (!parent) return NULL;
    FILETIME parent_start, self_start, exit_time, kernel, user;
    if (!GetProcessTimes(parent, &parent_start, &exit_time, &kernel, &user) ||
        !GetProcessTimes(GetCurrentProcess(), &self_start, &exit_time, &kernel, &user) ||
        CompareFileTime(&parent_start, &self_start) > 0 || WaitForSingleObject(parent, 0) != WAIT_TIMEOUT) {
        CloseHandle(parent);
        SetLastError(ERROR_PROCESS_ABORTED);
        return NULL;
    }
    return parent;
}

static DWORD lock_while_parent_alive(HANDLE mutex, HANDLE parent)
{
    HANDLE handles[] = { parent, mutex };
    DWORD wait = WaitForMultipleObjects(ARRAYSIZE(handles), handles, FALSE, INFINITE);
    if (wait == WAIT_OBJECT_0 + 1 || wait == WAIT_ABANDONED_0 + 1) return ERROR_SUCCESS;
    return wait == WAIT_FAILED ? GetLastError() : ERROR_PROCESS_ABORTED;
}

static DWORD check_parent_alive(HANDLE parent)
{
    DWORD wait = WaitForSingleObject(parent, 0);
    if (wait == WAIT_TIMEOUT) return ERROR_SUCCESS;
    return wait == WAIT_FAILED ? GetLastError() : ERROR_PROCESS_ABORTED;
}

/* Serialize STARTUPINFOEX's mutable command line using Windows argv quoting. */
static BOOL append(WCHAR **out, size_t *remaining, WCHAR ch, size_t count)
{
    if (count >= *remaining) return FALSE;
    for (size_t i = 0; i < count; ++i) *(*out)++ = ch;
    *remaining -= count;
    return TRUE;
}

static BOOL quote(WCHAR **out, size_t *remaining, PCWSTR arg)
{
    if (!append(out, remaining, L'"', 1)) return FALSE;
    while (*arg) {
        size_t backslashes = 0;
        while (*arg == L'\\') {
            ++backslashes;
            ++arg;
        }
        if (*arg == L'"' || *arg == L'\0') backslashes *= 2;
        if (*arg == L'"') ++backslashes;
        if (!append(out, remaining, L'\\', backslashes)) return FALSE;
        if (*arg && !append(out, remaining, *arg++, 1)) return FALSE;
    }
    return append(out, remaining, L'"', 1);
}

static DWORD command_line(WCHAR *buffer, PCWSTR bun, int count, WCHAR **args)
{
    WCHAR *out = buffer;
    size_t remaining = COMMAND_CAPACITY;
    if (!quote(&out, &remaining, bun)) return ERROR_BAD_LENGTH;
    for (int i = 0; i < count; ++i) {
        if (!append(&out, &remaining, L' ', 1) || !quote(&out, &remaining, args[i])) return ERROR_BAD_LENGTH;
    }
    *out = L'\0';
    return ERROR_SUCCESS;
}

static DWORD child_environment(PCWSTR data, WCHAR **environment)
{
    WCHAR windows[MAX_PATH], local_app_data[MAX_PATH];
    UINT size = GetSystemWindowsDirectoryW(windows, ARRAYSIZE(windows));
    if (!size) return GetLastError();
    if (size >= ARRAYSIZE(windows)) return ERROR_INSUFFICIENT_BUFFER;
    /* CreateProcessW requires the Local AppData root to redirect the AppContainer's profile paths. */
    HRESULT hr = SHGetFolderPathW(NULL, CSIDL_LOCAL_APPDATA, NULL, SHGFP_TYPE_CURRENT, local_app_data);
    if (FAILED(hr)) return (DWORD)hr;
    if (!local_app_data[0]) return ERROR_PATH_NOT_FOUND;

    /* A sorted, double-NUL-terminated block, not a copy of the host environment. */
    const PCWSTR keys[] = { L"HOME=", L"LOCALAPPDATA=", L"SystemRoot=", L"TEMP=", L"TMP=", L"USERPROFILE=", L"WINDIR=" };
    const PCWSTR values[] = { data, local_app_data, windows, data, data, data, windows };
    size_t total = 1;
    for (size_t i = 0; i < ARRAYSIZE(keys); ++i) total += wcslen(keys[i]) + wcslen(values[i]) + 1;
    WCHAR *out = malloc(total * sizeof(WCHAR));
    if (!out) return ERROR_NOT_ENOUGH_MEMORY;
    *environment = out;
    for (size_t i = 0; i < ARRAYSIZE(keys); ++i) {
        size_t key = wcslen(keys[i]), value = wcslen(values[i]) + 1;
        memcpy(out, keys[i], key * sizeof(WCHAR));
        memcpy(out + key, values[i], value * sizeof(WCHAR));
        out += key + value;
    }
    *out = L'\0';
    return ERROR_SUCCESS;
}

static DWORD verify_lpac(HANDLE token, const char **operation)
{
    /* TokenIsLessPrivilegedAppContainer can return ERROR_INVALID_PARAMETER on
       supported Windows builds. Check the token's effective package access
       instead: LPAC must match ALL RESTRICTED APPLICATION PACKAGES but not
       ALL APPLICATION PACKAGES. Everyone supplies the ordinary SID grant. */
    enum { regular_access = 1, restricted_access = 2 };
    SID everyone = { SID_REVISION, 1, SECURITY_WORLD_SID_AUTHORITY, { SECURITY_WORLD_RID } };
    SID system = { SID_REVISION, 1, SECURITY_NT_AUTHORITY, { SECURITY_LOCAL_SYSTEM_RID } };
    DWORD packages[SECURITY_MAX_SID_SIZE / sizeof(DWORD)], size = sizeof(packages);
    union {
        DWORD alignment;
        ACL acl;
        BYTE bytes[sizeof(ACL) + 3 * (sizeof(ACCESS_ALLOWED_ACE) - sizeof(DWORD) + SECURITY_MAX_SID_SIZE)];
    } dacl;
    SECURITY_DESCRIPTOR descriptor;

    *operation = "build LPAC verification descriptor";
    if (!CreateWellKnownSid(WinBuiltinAnyPackageSid, NULL, packages, &size) ||
        !InitializeAcl(&dacl.acl, sizeof(dacl.bytes), ACL_REVISION) ||
        !AddAccessAllowedAce(&dacl.acl, ACL_REVISION, regular_access | restricted_access, &everyone) ||
        !AddAccessAllowedAce(&dacl.acl, ACL_REVISION, regular_access, packages)) return GetLastError();
    /* AddAccessAllowedAce copied the SID; change its final RID for the next ACE. */
    *GetSidSubAuthority(packages, 1) = SECURITY_BUILTIN_PACKAGE_ANY_RESTRICTED_PACKAGE;
    if (!AddAccessAllowedAce(&dacl.acl, ACL_REVISION, restricted_access, packages) ||
        !InitializeSecurityDescriptor(&descriptor, SECURITY_DESCRIPTOR_REVISION) ||
        !SetSecurityDescriptorOwner(&descriptor, &system, FALSE) ||
        !SetSecurityDescriptorGroup(&descriptor, &system, FALSE) ||
        !SetSecurityDescriptorDacl(&descriptor, TRUE, &dacl.acl, FALSE)) return GetLastError();

    HANDLE identification;
    *operation = "duplicate Bun token for LPAC access check";
    if (!DuplicateTokenEx(token, TOKEN_QUERY, NULL, SecurityIdentification, TokenImpersonation,
                          &identification)) return GetLastError();
    GENERIC_MAPPING mapping = {0};
    PRIVILEGE_SET privileges;
    DWORD privilege_size = sizeof(privileges), granted;
    BOOL allowed;
    *operation = "verify Bun LPAC access";
    DWORD error;
    if (!AccessCheck(&descriptor, identification, MAXIMUM_ALLOWED, &mapping,
                     &privileges, &privilege_size, &granted, &allowed)) {
        error = GetLastError();
    } else {
        error = allowed && (granted & (regular_access | restricted_access)) == restricted_access
                    ? ERROR_SUCCESS : ERROR_ACCESS_DENIED;
    }
    CloseHandle(identification);
    return error;
}

static DWORD verify_child(HANDLE process, HANDLE job, PSID sid, const char **operation)
{
    BOOL in_job;
    *operation = "verify Bun job membership";
    if (!IsProcessInJob(process, job, &in_job)) return GetLastError();
    if (!in_job) return ERROR_ACCESS_DENIED;

    HANDLE token;
    *operation = "open Bun process token";
    if (!OpenProcessToken(process, TOKEN_QUERY | TOKEN_DUPLICATE, &token)) return GetLastError();
    DWORD length, error;
    TOKEN_GROUPS capabilities;
    union {
        TOKEN_APPCONTAINER_INFORMATION info;
        BYTE buffer[sizeof(TOKEN_APPCONTAINER_INFORMATION) + SECURITY_MAX_SID_SIZE];
    } app;
    *operation = "verify Bun AppContainer SID";
    if (!GetTokenInformation(token, TokenAppContainerSid, app.buffer, sizeof(app.buffer), &length)) {
        error = GetLastError();
    } else if (!app.info.TokenAppContainer || !EqualSid(sid, app.info.TokenAppContainer)) {
        error = ERROR_ACCESS_DENIED;
    } else {
        *operation = "verify Bun has no capabilities";
        if (!GetTokenInformation(token, TokenCapabilities, &capabilities, sizeof(capabilities), &length)) {
            error = GetLastError();
        } else if (capabilities.GroupCount) {
            error = ERROR_ACCESS_DENIED;
        } else {
            error = verify_lpac(token, operation);
        }
    }
    CloseHandle(token);
    return error;
}

static DWORD run_sandbox(HANDLE parent, PSID sid, PCWSTR bun, PCWSTR plugin, PCWSTR data, int argc, WCHAR **argv)
{
    DWORD result = LAUNCH_FAILED, error = ERROR_SUCCESS;
    const char *operation = "create job";
    HANDLE job = CreateJobObjectW(NULL, NULL);
    if (!job) {
        diagnostic(operation, GetLastError());
        return result;
    }
    JOBOBJECT_EXTENDED_LIMIT_INFORMATION limits = {0};
    limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE | JOB_OBJECT_LIMIT_ACTIVE_PROCESS;
    limits.BasicLimitInformation.ActiveProcessLimit = 1;
    STARTUPINFOEXW startup = {0};
    PROCESS_INFORMATION process = {0};
    SIZE_T size = 0;
    BOOL initialized = FALSE;
    HANDLE stdio[3] = {0};
    WCHAR *line = NULL, *environment = NULL;
    if (!SetInformationJobObject(job, JobObjectExtendedLimitInformation, &limits, sizeof(limits))) goto failed_win32;

    operation = "duplicate stdio";
    const DWORD handles[] = { STD_INPUT_HANDLE, STD_OUTPUT_HANDLE, STD_ERROR_HANDLE };
    HANDLE self = GetCurrentProcess();
    for (size_t i = 0; i < ARRAYSIZE(handles); ++i) {
        HANDLE handle = GetStdHandle(handles[i]);
        if (!handle || handle == INVALID_HANDLE_VALUE) {
            error = ERROR_INVALID_HANDLE;
            goto done;
        }
        if (!DuplicateHandle(self, handle, self, &stdio[i], 0, TRUE, DUPLICATE_SAME_ACCESS)) goto failed_win32;
    }
    startup.StartupInfo.cb = sizeof(startup);
    startup.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
    startup.StartupInfo.hStdInput = stdio[0];
    startup.StartupInfo.hStdOutput = stdio[1];
    startup.StartupInfo.hStdError = stdio[2];

    operation = "initialize process attributes";
    InitializeProcThreadAttributeList(NULL, 5, 0, &size);
    if (!size) goto failed_win32;
    startup.lpAttributeList = malloc(size);
    if (!startup.lpAttributeList) {
        error = ERROR_NOT_ENOUGH_MEMORY;
        goto done;
    }
    if (!InitializeProcThreadAttributeList(startup.lpAttributeList, 5, 0, &size)) goto failed_win32;
    initialized = TRUE;
    SECURITY_CAPABILITIES security = {0};
    security.AppContainerSid = sid;
    DWORD child_policy = PROCESS_CREATION_CHILD_PROCESS_RESTRICTED;
    DWORD package_policy = PROCESS_CREATION_ALL_APPLICATION_PACKAGES_OPT_OUT;
    /* The job is attached during CreateProcess, not after: even a hard kill during launch cannot orphan Bun. */
    if (!UpdateProcThreadAttribute(startup.lpAttributeList, 0, PROC_THREAD_ATTRIBUTE_JOB_LIST, &job, sizeof(job), NULL, NULL) ||
        !UpdateProcThreadAttribute(startup.lpAttributeList, 0, PROC_THREAD_ATTRIBUTE_HANDLE_LIST, stdio, sizeof(stdio), NULL, NULL) ||
        !UpdateProcThreadAttribute(startup.lpAttributeList, 0, PROC_THREAD_ATTRIBUTE_SECURITY_CAPABILITIES, &security, sizeof(security), NULL, NULL) ||
        !UpdateProcThreadAttribute(startup.lpAttributeList, 0, PROC_THREAD_ATTRIBUTE_CHILD_PROCESS_POLICY, &child_policy, sizeof(child_policy), NULL, NULL) ||
        !UpdateProcThreadAttribute(startup.lpAttributeList, 0, PROC_THREAD_ATTRIBUTE_ALL_APPLICATION_PACKAGES_POLICY, &package_policy, sizeof(package_policy), NULL, NULL)) goto failed_win32;

    operation = "build Bun invocation";
    line = malloc(COMMAND_CAPACITY * sizeof(WCHAR));
    if (!line) {
        error = ERROR_NOT_ENOUGH_MEMORY;
        goto done;
    }
    error = command_line(line, bun, argc, argv);
    if (error) goto done;

    operation = "build AppContainer environment";
    error = child_environment(data, &environment);
    if (error) goto done;
    operation = "check parent before creating Bun";
    error = check_parent_alive(parent);
    if (error) goto done;

    operation = "create AppContainer process";
    /* Detach from the console without affecting redirected stdio. CREATE_NO_WINDOW can fail during LPAC child initialization. */
    if (!CreateProcessW(bun, line, NULL, NULL, TRUE,
                        EXTENDED_STARTUPINFO_PRESENT | DETACHED_PROCESS | CREATE_UNICODE_ENVIRONMENT | CREATE_SUSPENDED,
                        environment, plugin, &startup.StartupInfo, &process)) goto failed_win32;
    error = verify_child(process.hProcess, job, sid, &operation);
    if (error) goto done;
    operation = "check parent before resuming Bun";
    error = check_parent_alive(parent);
    if (error) goto done;
    operation = "resume Bun";
    if (ResumeThread(process.hThread) == (DWORD)-1) goto failed_win32;

    HANDLE waiting[] = { parent, process.hProcess };
    DWORD wait = WaitForMultipleObjects(ARRAYSIZE(waiting), waiting, FALSE, INFINITE);
    operation = "wait for parent or Bun";
    if (wait == WAIT_FAILED) goto failed_win32;
    if (wait == WAIT_OBJECT_0) {
        error = ERROR_PROCESS_ABORTED;
        goto done;
    }
    if (wait == WAIT_OBJECT_0 + 1 && !GetExitCodeProcess(process.hProcess, &result)) goto failed_win32;
    goto done;

failed_win32:
    error = GetLastError();
done:
    CloseHandle(job);
    if (process.hProcess) {
        if (error) TerminateProcess(process.hProcess, LAUNCH_FAILED);
        WaitForSingleObject(process.hProcess, INFINITE);
        CloseHandle(process.hProcess);
        CloseHandle(process.hThread);
    }
    if (initialized) DeleteProcThreadAttributeList(startup.lpAttributeList);
    free(startup.lpAttributeList);
    free(line);
    free(environment);
    for (size_t i = 0; i < ARRAYSIZE(stdio); ++i) if (stdio[i]) CloseHandle(stdio[i]);
    if (error) diagnostic(operation, error);
    return result;
}

static DWORD launch(int argc, WCHAR **argv)
{
    if (argc < 8 || wcscmp(argv[6], L"--") || !valid_name(argv[1])) {
        diagnostic("usage: <app-container-name> <bun.exe> <runtimeDir> <plugin.root> <dataDir> -- <bun args...>", ERROR_INVALID_PARAMETER);
        return LAUNCH_FAILED;
    }
    HANDLE parent = open_parent();
    if (!parent) {
        diagnostic("open parent", GetLastError());
        return LAUNCH_FAILED;
    }
    DWORD result = LAUNCH_FAILED;
    PSID sid = NULL;
    WCHAR mutex_name[96];
    swprintf_s(mutex_name, ARRAYSIZE(mutex_name), L"Local\\cgs-plugin-sandbox.%ls", argv[1]);
    HANDLE session = CreateMutexW(NULL, FALSE, mutex_name);
    HANDLE acl = NULL;
    BOOL session_locked = FALSE, acl_locked = FALSE;
    const char *operation = "lock AppContainer";
    DWORD error = session ? lock_while_parent_alive(session, parent) : GetLastError();
    if (error) goto done;
    session_locked = TRUE;

    operation = "create or derive AppContainer profile";
    HRESULT hr = CreateAppContainerProfile(argv[1], L"CGS desktop plugin", L"Isolated CGS desktop plugin", NULL, 0, &sid);
    if (hr == HRESULT_FROM_WIN32(ERROR_ALREADY_EXISTS)) hr = DeriveAppContainerSidFromAppContainerName(argv[1], &sid);
    if (FAILED(hr) || !sid) {
        error = FAILED(hr) ? (DWORD)hr : ERROR_INVALID_SID;
        goto done;
    }
    operation = "lock sandbox ACL updates";
    /* Runtime and Bun are shared between profiles; serialize each ACL read/modify/write operation. */
    acl = CreateMutexW(NULL, FALSE, L"Local\\cgs-plugin-sandbox-acl-v1");
    error = acl ? lock_while_parent_alive(acl, parent) : GetLastError();
    if (error) goto done;
    acl_locked = TRUE;

    operation = "prepare sandbox ACLs";
    error = prepare_sandbox_files(sid, argv[2], argv[3], argv[4], argv[5]);
    ReleaseMutex(acl);
    acl_locked = FALSE;
    if (!error) result = run_sandbox(parent, sid, argv[2], argv[4], argv[5], argc - 7, argv + 7);

done:
    if (error) diagnostic(operation, error);
    if (sid) FreeSid(sid);
    if (acl_locked) ReleaseMutex(acl);
    if (acl) CloseHandle(acl);
    if (session_locked) ReleaseMutex(session);
    if (session) CloseHandle(session);
    CloseHandle(parent);
    return result;
}

int WINAPI wWinMain(HINSTANCE instance, HINSTANCE previous, PWSTR command, int show)
{
    (void)instance;
    (void)previous;
    (void)command;
    (void)show;
    int argc;
    WCHAR **argv = CommandLineToArgvW(GetCommandLineW(), &argc);
    if (!argv) {
        diagnostic("parse arguments", GetLastError());
        return LAUNCH_FAILED;
    }
    DWORD result = launch(argc, argv);
    LocalFree(argv);
    return (int)result;
}
