#include "sandbox.h"

#include <aclapi.h>
#include <stddef.h>
#include <stdlib.h>
#include <string.h>
#include <userenv.h>
#include <wchar.h>

#define PATH_CAPACITY 32768
#define MAX_DIRECTORY_DEPTH 128
#define INHERIT_BOTH (OBJECT_INHERIT_ACE | CONTAINER_INHERIT_ACE)

static BOOL within(PCWSTR root, PCWSTR file)
{
    int n = (int)wcslen(root);
    return wcslen(file) >= (size_t)n && (file[n] == L'\0' || file[n] == L'\\') &&
           CompareStringOrdinal(root, n, file, n, TRUE) == CSTR_EQUAL;
}

static BOOL overlaps(PCWSTR first, PCWSTR second)
{
    return within(first, second) || within(second, first);
}

/* Only normalized DOS drive paths; never devices, UNC paths, ADS, or dot components. */
static BOOL local_path(PCWSTR path)
{
    size_t n = wcslen(path);
    if (n < 4 || n + 7 > PATH_CAPACITY || path[1] != L':' || path[2] != L'\\' ||
        !((path[0] >= L'A' && path[0] <= L'Z') || (path[0] >= L'a' && path[0] <= L'z'))) {
        return FALSE;
    }
    const WCHAR *start = path + 3;
    for (const WCHAR *p = start; ; ++p) {
        if (*p == L'\\' || *p == L'\0') {
            if (p == start || p[-1] == L'.' || p[-1] == L' ') return FALSE;
            if (*p == L'\0') return TRUE;
            start = p + 1;
        } else if (*p < 32 || wcschr(L":/*?\"<>|", *p)) {
            return FALSE;
        }
    }
}

static DWORD protected_paths(PCWSTR bun, PCWSTR runtime, PCWSTR plugin, PCWSTR data)
{
    HANDLE token;
    if (!OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &token)) return GetLastError();
    WCHAR profile[PATH_CAPACITY];
    DWORD length = ARRAYSIZE(profile) - ARRAYSIZE(L"\\.cgs");
    BOOL found = GetUserProfileDirectoryW(token, profile, &length);
    DWORD error = found ? ERROR_SUCCESS : GetLastError();
    CloseHandle(token);
    if (error) return error;

    const PCWSTR targets[] = { bun, runtime, plugin, data };
    for (size_t i = 0; i < ARRAYSIZE(targets); ++i) {
        if (within(targets[i], profile)) return ERROR_ACCESS_DENIED;
    }
    wcscat_s(profile, ARRAYSIZE(profile), L"\\.cgs");
    for (size_t i = 0; i < ARRAYSIZE(targets); ++i) {
        if (within(targets[i], profile)) return ERROR_ACCESS_DENIED;
    }
    return ERROR_SUCCESS;
}

static DWORD open_entry(PCWSTR path, DWORD access, BOOL directory, HANDLE *result)
{
    HANDLE entry = CreateFileW(path, access, FILE_SHARE_READ | FILE_SHARE_WRITE, NULL, OPEN_EXISTING,
                               FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT, NULL);
    if (entry == INVALID_HANDLE_VALUE) return GetLastError();
    BY_HANDLE_FILE_INFORMATION info;
    DWORD error = ERROR_SUCCESS;
    if (!GetFileInformationByHandle(entry, &info)) {
        error = GetLastError();
    } else if ((info.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) ||
               !!(info.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) != directory ||
               (!directory && info.nNumberOfLinks != 1)) {
        error = ERROR_ACCESS_DENIED;
    }
    if (error) CloseHandle(entry);
    else *result = entry;
    return error;
}

static DWORD grant(HANDLE entry, PSID sid, DWORD rights, DWORD inheritance)
{
    PSECURITY_DESCRIPTOR desc = NULL;
    PACL dacl = NULL, updated = NULL;
    DWORD error = GetSecurityInfo(entry, SE_FILE_OBJECT, DACL_SECURITY_INFORMATION,
                                  NULL, NULL, &dacl, NULL, &desc);
    if (error) return error;
    if (!dacl) {
        LocalFree(desc);
        return ERROR_INVALID_ACL;
    }
    for (DWORD i = 0; i < dacl->AceCount; ++i) {
        void *raw;
        if (!GetAce(dacl, i, &raw)) break;
        const ACCESS_ALLOWED_ACE *ace = raw;
        if (ace->Header.AceType == ACCESS_ALLOWED_ACE_TYPE &&
            (ace->Header.AceFlags & ~(DWORD)INHERITED_ACE) == inheritance && ace->Mask == rights &&
            EqualSid(sid, (PSID)&ace->SidStart)) {
            LocalFree(desc);
            return ERROR_SUCCESS;
        }
    }
    EXPLICIT_ACCESSW access = {0};
    access.grfAccessPermissions = rights;
    access.grfAccessMode = GRANT_ACCESS;
    access.grfInheritance = inheritance;
    BuildTrusteeWithSidW(&access.Trustee, sid);
    error = SetEntriesInAclW(1, &access, dacl, &updated);
    if (!error) error = SetSecurityInfo(entry, SE_FILE_OBJECT, DACL_SECURITY_INFORMATION, NULL, NULL, updated, NULL);
    LocalFree(updated);
    LocalFree(desc);
    return error;
}

static DWORD label_data(HANDLE entry, BOOL directory)
{
    /* Low integrity is required in addition to the AppContainer SID's write ACE. */
    SID low = { SID_REVISION, 1, SECURITY_MANDATORY_LABEL_AUTHORITY, { SECURITY_MANDATORY_LOW_RID } };
    union {
        ACL acl;
        BYTE bytes[sizeof(ACL) + sizeof(SYSTEM_MANDATORY_LABEL_ACE) + sizeof(SID) - sizeof(DWORD)];
    } sacl;
    if (!InitializeAcl(&sacl.acl, sizeof(sacl.bytes), ACL_REVISION) ||
        !AddMandatoryAce(&sacl.acl, ACL_REVISION, directory ? INHERIT_BOTH : 0,
                         SYSTEM_MANDATORY_LABEL_NO_WRITE_UP, &low)) return GetLastError();
    return SetSecurityInfo(entry, SE_FILE_OBJECT, LABEL_SECURITY_INFORMATION, NULL, NULL, NULL, &sacl.acl);
}

static DWORD access_tree(HANDLE entry, WCHAR *path, size_t length, PSID sid, BOOL directory, BOOL write, unsigned depth)
{
    if (depth == MAX_DIRECTORY_DEPTH) return ERROR_DIRECTORY;
    DWORD error = write ? label_data(entry, directory) : ERROR_SUCCESS;
    if (!error) {
        DWORD rights = write ? FILE_GENERIC_READ | FILE_GENERIC_WRITE | DELETE
                             : FILE_GENERIC_READ | FILE_GENERIC_EXECUTE;
        if (write && directory) rights |= FILE_DELETE_CHILD;
        error = grant(entry, sid, rights, (write && directory) ? INHERIT_BOTH : 0);
    }
    if (!error && directory) {
        WIN32_FIND_DATAW item;
        path[length] = L'\\';
        path[length + 1] = L'*';
        path[length + 2] = L'\0';
        HANDLE search = FindFirstFileW(path, &item);
        if (search == INVALID_HANDLE_VALUE) {
            error = GetLastError();
            if (error == ERROR_FILE_NOT_FOUND) error = ERROR_SUCCESS;
        } else {
            do {
                if (!wcscmp(item.cFileName, L".") || !wcscmp(item.cFileName, L"..")) continue;
                size_t count = wcslen(item.cFileName);
                if (length + count + 4 >= PATH_CAPACITY) {
                    error = ERROR_FILENAME_EXCED_RANGE;
                    break;
                }
                memcpy(path + length + 1, item.cFileName, (count + 1) * sizeof(WCHAR));
                HANDLE child;
                BOOL child_dir = !!(item.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY);
                error = open_entry(path, MAXIMUM_ALLOWED, child_dir, &child);
                if (!error) {
                    error = access_tree(child, path, length + count + 1, sid, child_dir, write, depth + 1);
                    CloseHandle(child);
                }
                if (error) break;
            } while (FindNextFileW(search, &item));
            if (!error && GetLastError() != ERROR_NO_MORE_FILES) error = GetLastError();
            FindClose(search);
        }
        path[length] = L'\0';
    }
    return error;
}

static PCWSTR failed_path;

PCWSTR sandbox_failed_path(void)
{
    return failed_path;
}

/* Read the DACL without write access so a running image or an open runtime file does not block the check. */
static BOOL has_scope_ace(PCWSTR path, PSID sid, BOOL directory, BOOL write)
{
    PSECURITY_DESCRIPTOR desc = NULL;
    PACL dacl = NULL;
    DWORD rights = write ? FILE_GENERIC_READ | FILE_GENERIC_WRITE | DELETE
                         : FILE_GENERIC_READ | FILE_GENERIC_EXECUTE;
    if (write && directory) rights |= FILE_DELETE_CHILD;
    DWORD inheritance = (write && directory) ? INHERIT_BOTH : 0;
    if (GetNamedSecurityInfoW((LPWSTR)path, SE_FILE_OBJECT, DACL_SECURITY_INFORMATION,
                              NULL, NULL, &dacl, NULL, &desc) != ERROR_SUCCESS) return FALSE;
    BOOL found = FALSE;
    for (DWORD i = 0; dacl && i < dacl->AceCount && !found; ++i) {
        void *raw;
        if (!GetAce(dacl, i, &raw)) break;
        const ACCESS_ALLOWED_ACE *ace = raw;
        found = ace->Header.AceType == ACCESS_ALLOWED_ACE_TYPE &&
                (ace->Header.AceFlags & ~(DWORD)INHERITED_ACE) == inheritance &&
                ace->Mask == rights && EqualSid(sid, (PSID)&ace->SidStart);
    }
    LocalFree(desc);
    return found;
}

static DWORD prepare_scope(WCHAR *paths, PCWSTR input, PSID sid, BOOL directory, BOOL write)
{
    WCHAR *path = paths, *normalized = paths + PATH_CAPACITY;
    wcscpy_s(path, PATH_CAPACITY, L"\\\\?\\");
    wcscat_s(path, PATH_CAPACITY, input);
    size_t length = wcslen(path);

    HANDLE held[MAX_DIRECTORY_DEPTH];
    size_t count = 0;
    DWORD error = ERROR_SUCCESS;
    /* Pin each ancestor (read attributes only); never grant on one. */
    for (WCHAR *separator = wcschr(path + 7, L'\\'); separator; separator = wcschr(separator + 1, L'\\')) {
        if (count == ARRAYSIZE(held) - 1) {
            error = ERROR_DIRECTORY;
            break;
        }
        *separator = L'\0';
        error = open_entry(path, FILE_READ_ATTRIBUTES, TRUE, &held[count]);
        *separator = L'\\';
        if (error) break;
        ++count;
    }
    if (!error) {
        /* MAXIMUM_ALLOWED suppresses SetSecurityInfo's implicit propagation. Check
           each existing object by handle before changing it; only new data inherits. */
        error = open_entry(path, MAXIMUM_ALLOWED, directory, &held[count]);
        if (!error) {
            HANDLE entry = held[count++];
            WCHAR format[16];
            DWORD size = GetFinalPathNameByHandleW(entry, normalized, PATH_CAPACITY, FILE_NAME_NORMALIZED);
            if (!size) error = GetLastError();
            else if (size >= PATH_CAPACITY || _wcsicmp(path, normalized)) error = ERROR_BAD_PATHNAME;
            else if (!GetVolumeInformationByHandleW(entry, NULL, 0, NULL, NULL, NULL, format, ARRAYSIZE(format))) {
                error = GetLastError();
            } else if (_wcsicmp(format, L"NTFS")) {
                error = ERROR_NOT_SUPPORTED;
            } else {
                error = access_tree(entry, path, length, sid, directory, write, 0);
            }
        }
    }
    while (count) CloseHandle(held[--count]);
    return error;
}

DWORD prepare_sandbox_files(PSID sid, PCWSTR bun, PCWSTR runtime, PCWSTR plugin, PCWSTR data)
{
    if (!local_path(bun) || !local_path(runtime) || !local_path(plugin) || !local_path(data) ||
        _wcsicmp(wcsrchr(bun, L'\\') + 1, L"bun.exe") ||
        overlaps(bun, data) || overlaps(runtime, data) || overlaps(plugin, data)) return ERROR_BAD_PATHNAME;
    DWORD error = protected_paths(bun, runtime, plugin, data);
    if (error) return error;
    WCHAR *paths = malloc(2 * PATH_CAPACITY * sizeof(WCHAR));
    if (!paths) return ERROR_NOT_ENOUGH_MEMORY;
    error = has_scope_ace(bun, sid, FALSE, FALSE) ? ERROR_SUCCESS : prepare_scope(paths, bun, sid, FALSE, FALSE);
    if (error) { failed_path = bun; free(paths); return error; }
    error = has_scope_ace(runtime, sid, TRUE, FALSE) ? ERROR_SUCCESS : prepare_scope(paths, runtime, sid, TRUE, FALSE);
    if (error) { failed_path = runtime; free(paths); return error; }
    /* The installed plugin root is new after the pre-grant pass, so it is always prepared. */
    error = prepare_scope(paths, plugin, sid, TRUE, FALSE);
    if (error) { failed_path = plugin; free(paths); return error; }
    error = has_scope_ace(data, sid, TRUE, TRUE) ? ERROR_SUCCESS : prepare_scope(paths, data, sid, TRUE, TRUE);
    if (error) { failed_path = data; free(paths); return error; }
    free(paths);
    return ERROR_SUCCESS;
}
