#define _GNU_SOURCE
// Narrow host adapter private to state: owner proof for a held file descriptor
// and per-thread app-lock reentry tracking for same-process nesting.
#include <stdint.h>
#include <stddef.h>
#include "private_write.h"
#if defined(_MSC_VER)
#define LANDO_STATE_TLS __declspec(thread)
#else
#define LANDO_STATE_TLS _Thread_local
#endif

#if defined(_WIN32)
#include <windows.h>
#include <aclapi.h>
#include <string.h>

/* A Blood descriptor is an index into its own table here, so nothing can be asked of one. */
int64_t lando_state_fd_owner_v1(int32_t fd) { (void)fd; return -1; }
int64_t lando_state_fd_dir_access_v1(int32_t fd, uint32_t mode, uint32_t *gid) { (void)fd; (void)mode; (void)gid; return -1; }

struct token_sids {
    union { TOKEN_USER info; unsigned char bytes[sizeof(TOKEN_USER) + SECURITY_MAX_SID_SIZE]; } user;
    union { TOKEN_OWNER info; unsigned char bytes[sizeof(TOKEN_OWNER) + SECURITY_MAX_SID_SIZE]; } owner;
};

static int read_token(struct token_sids *sids) {
    HANDLE token;
    DWORD size;
    if (!OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &token)) return 0;
    int ok = GetTokenInformation(token, TokenUser, &sids->user, sizeof sids->user, &size) &&
        GetTokenInformation(token, TokenOwner, &sids->owner, sizeof sids->owner, &size);
    CloseHandle(token);
    return ok;
}

/* What one entry of the access list lets somebody else do to the file. */
static int64_t entry_access(const ACE_HEADER *header, const struct token_sids *me) {
    const DWORD writes = FILE_WRITE_DATA | FILE_APPEND_DATA | FILE_WRITE_EA | FILE_WRITE_ATTRIBUTES |
        FILE_DELETE_CHILD | DELETE | WRITE_DAC | WRITE_OWNER | GENERIC_WRITE | GENERIC_ALL | MAXIMUM_ALLOWED;
    /* Entries that only new children inherit say nothing about this file. */
    if (header->AceFlags & INHERIT_ONLY_ACE) return LANDO_WRITE_PRIVATE;
    /* Denials can only take rights away. Ignoring them never admits anybody. */
    if (header->AceType == ACCESS_DENIED_ACE_TYPE) return LANDO_WRITE_PRIVATE;
    if (header->AceType != ACCESS_ALLOWED_ACE_TYPE) return LANDO_WRITE_UNPROVEN;
    const ACCESS_ALLOWED_ACE *ace = (const ACCESS_ALLOWED_ACE *)header;
    PSID sid = (PSID)&ace->SidStart;
    if (!(ace->Mask & writes) || EqualSid(sid, me->user.info.User.Sid) || EqualSid(sid, me->owner.info.Owner) ||
        IsWellKnownSid(sid, WinLocalSystemSid) || IsWellKnownSid(sid, WinBuiltinAdministratorsSid) ||
        IsWellKnownSid(sid, WinCreatorOwnerRightsSid)) return LANDO_WRITE_PRIVATE;
    if (IsWellKnownSid(sid, WinWorldSid) || IsWellKnownSid(sid, WinAuthenticatedUserSid) ||
        IsWellKnownSid(sid, WinBuiltinUsersSid)) return LANDO_WRITE_WORLD;
    return LANDO_WRITE_SHARED;
}

static int same_file(HANDLE file, uint64_t volume, uint64_t low, uint64_t high) {
    FILE_ID_INFO id;
    uint64_t parts[2];
    if (!GetFileInformationByHandleEx(file, FileIdInfo, &id, sizeof id)) return 0;
    memcpy(parts, &id.FileId, sizeof parts);
    return id.VolumeSerialNumber == volume && parts[0] == low && parts[1] == high;
}

static int64_t handle_access(HANDLE file) {
    PSECURITY_DESCRIPTOR found = NULL;
    PSID owner = NULL;
    PACL list = NULL;
    struct token_sids me;
    if (!read_token(&me) || GetSecurityInfo(file, SE_FILE_OBJECT,
            OWNER_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION, &owner, NULL, &list, NULL, &found) != ERROR_SUCCESS)
        return -1;
    int64_t result = LANDO_WRITE_PRIVATE;
    if (!owner) result = -1;
    /* What an elevated process creates belongs to its token's owner, the Administrators group. */
    else if (!EqualSid(owner, me.user.info.User.Sid) && !EqualSid(owner, me.owner.info.Owner)) result = -2;
    else if (!list) result = LANDO_WRITE_WORLD;
    else for (DWORD i = 0; i < list->AceCount && result == LANDO_WRITE_PRIVATE; i++) {
        void *entry;
        result = GetAce(list, i, &entry) ? entry_access(entry, &me) : -1;
    }
    LocalFree(found);
    return result;
}

/* Who may change the file at `path`, provided it is still the one with this identity. */
int64_t lando_state_path_access_v1(const char *path, uint64_t volume, uint64_t low, uint64_t high) {
    wchar_t wide[32768 + 4] = L"\\\\?\\";
    int drive = path[0] && path[1] == ':';
    wchar_t *name = drive ? wide + 4 : wide;
    if (!MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, path, -1, name, 32768)) return -1;
    /* The long-path prefix turns off the usual slash conversion. */
    for (wchar_t *c = name; *c; c++) if (*c == L'/') *c = L'\\';
    HANDLE file = CreateFileW(wide, READ_CONTROL | FILE_READ_ATTRIBUTES,
        FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, NULL, OPEN_EXISTING,
        FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT, NULL);
    if (file == INVALID_HANDLE_VALUE) return -1;
    int64_t result = same_file(file, volume, low, high) ? handle_access(file) : -1;
    CloseHandle(file);
    return result;
}

int64_t lando_state_consent_mode_v1(int32_t fd) { (void)fd; return -1; }
int64_t lando_state_managed_mode_v1(int32_t fd, uint32_t mode) { (void)fd; (void)mode; return -1; }
int64_t lando_state_account_v1(unsigned char *out, size_t cap) { (void)out; (void)cap; return -1; }
#else
int64_t lando_state_path_access_v1(const char *path, uint64_t volume, uint64_t low, uint64_t high) {
    (void)path; (void)volume; (void)low; (void)high;
    return -1;
}
#include <pwd.h>
#include <stdio.h>
#include <sys/stat.h>
#include <unistd.h>
int64_t lando_state_fd_owner_v1(int32_t fd) {
    struct stat st;
    if (fstat(fd, &st) != 0) return -1;
    if (st.st_uid != geteuid()) return -2;
    return 0;
}
int64_t lando_state_fd_dir_access_v1(int32_t fd, uint32_t mode, uint32_t *gid) {
    struct stat st, after;
    if (fstat(fd, &st) != 0 || !S_ISDIR(st.st_mode) || (st.st_mode & 07777) != (mode & 07777))
        return -1;
    if (st.st_uid != geteuid()) return -2;
    uint32_t access = lando_state_write_access_v1(st.st_mode, st.st_gid, st.st_uid, st.st_uid);
    if (fstat(fd, &after) != 0 || after.st_dev != st.st_dev || after.st_ino != st.st_ino ||
        after.st_uid != st.st_uid || after.st_gid != st.st_gid || after.st_mode != st.st_mode)
        return -1;
    *gid = st.st_gid;
    return access;
}
int64_t lando_state_consent_mode_v1(int32_t fd) {
    return fchmod(fd, 0600);
}
int64_t lando_state_managed_mode_v1(int32_t fd, uint32_t mode) {
    return fchmod(fd, mode);
}
// The system's record of the current user as "name\0home\0uid\0gid", or -1.
int64_t lando_state_account_v1(unsigned char *out, size_t cap) {
    char data[16384];
    struct passwd entry, *found = NULL;
    if (getpwuid_r(geteuid(), &entry, data, sizeof data, &found) != 0 || found == NULL) return -1;
    int count = snprintf((char *)out, cap, "%s%c%s%c%lu%c%lu", found->pw_name, 0, found->pw_dir, 0,
        (unsigned long)found->pw_uid, 0, (unsigned long)found->pw_gid);
    return count < 0 || (size_t)count >= cap ? -1 : count;
}
#endif

#if defined(__linux__)
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>

struct ownership_walk {
    uid_t uid;
    gid_t gid;
    dev_t device;
    const char *storage;
    struct stat storage_stat;
    int storage_found;
    struct timespec end;
    size_t seen;
};

static int walk_ownership(struct ownership_walk *walk, int fd, const char *path, unsigned depth) {
    struct timespec now;
    struct stat st;
    if (++walk->seen > 20000 || depth > 32 || clock_gettime(CLOCK_MONOTONIC, &now) != 0 ||
        now.tv_sec > walk->end.tv_sec || fstat(fd, &st) != 0) return -1;
    if (st.st_dev != walk->device || S_ISLNK(st.st_mode)) return 0;
    size_t len = strlen(walk->storage);
    if ((len != 0 && strncmp(path, walk->storage, len) == 0 && (path[len] == 0 || path[len] == '/')) ||
        (walk->storage_found && st.st_dev == walk->storage_stat.st_dev && st.st_ino == walk->storage_stat.st_ino)) return 0;
    if (!S_ISDIR(st.st_mode) && !S_ISREG(st.st_mode)) return 0;
    if (st.st_uid == 0 && (S_ISDIR(st.st_mode) || st.st_nlink == 1) &&
        fchownat(fd, "", walk->uid, walk->gid, AT_EMPTY_PATH) != 0) return -1;
    if (!S_ISDIR(st.st_mode)) return 0;
    int readable = openat(fd, ".", O_RDONLY | O_DIRECTORY | O_CLOEXEC);
    if (readable < 0) return -1;
    DIR *children = fdopendir(readable);
    if (children == NULL) {
        close(readable);
        return -1;
    }
    int result = 0;
    for (;;) {
        errno = 0;
        struct dirent *entry = readdir(children);
        if (entry == NULL) {
            if (errno != 0) result = -1;
            break;
        }
        if (strcmp(entry->d_name, ".") == 0 || strcmp(entry->d_name, "..") == 0) continue;
        char name[PATH_MAX];
        int count = snprintf(name, sizeof name, "%s/%s", path, entry->d_name);
        if (count < 0 || (size_t)count >= sizeof name) { result = -1; break; }
        int child = openat(fd, entry->d_name, O_PATH | O_NOFOLLOW | O_CLOEXEC);
        if (child < 0) { result = -1; break; }
        result = walk_ownership(walk, child, name, depth + 1);
        close(child);
        if (result != 0) break;
    }
    closedir(children);
    return result;
}

int64_t lando_state_repair_owner_v1(const char *root, const char *target, const char *storage,
        uint32_t uid, uint32_t gid, uint64_t device, uint64_t inode) {
    size_t root_len = strlen(root);
    if (geteuid() != 0 || uid == 0 || root[0] != '/' || root_len < 2 || root[root_len - 1] == '/' ||
        strncmp(root, target, root_len) != 0 || (target[root_len] != 0 && target[root_len] != '/')) return -1;
    const char *part = target + 1;
    int fd = open("/", O_PATH | O_DIRECTORY | O_CLOEXEC);
    if (fd < 0) return -1;
    int64_t result = -1;
    struct stat st;
    dev_t root_device = 0;
    uid_t parent_uid = 0;
    while (*part != 0) {
        size_t size = strcspn(part, "/");
        char component[NAME_MAX + 1];
        if (size == 0 || size > NAME_MAX || (size == 1 && part[0] == '.') ||
            (size == 2 && memcmp(part, "..", 2) == 0)) goto done;
        memcpy(component, part, size);
        component[size] = 0;
        int next = openat(fd, component, O_PATH | O_NOFOLLOW | O_CLOEXEC);
        if (next < 0) goto done;
        close(fd);
        fd = next;
        if (fstat(fd, &st) != 0 || S_ISLNK(st.st_mode)) goto done;
        part += size;
        size_t offset = (size_t)(part - target);
        if (offset <= root_len) {
            if (!S_ISDIR(st.st_mode) || (st.st_uid != 0 && st.st_uid != uid) ||
                ((st.st_mode & 022) && !(st.st_uid == 0 && (st.st_mode & S_ISVTX)))) goto done;
            if (offset == root_len) {
                if (parent_uid != uid) goto done;
                root_device = st.st_dev;
            }
        } else if (st.st_dev != root_device) goto done;
        parent_uid = st.st_uid;
        if (*part == '/') {
            if (!S_ISDIR(st.st_mode) || part[1] == 0) goto done;
            part++;
        }
    }
    if (root_device != (dev_t)device || st.st_ino != (ino_t)inode || st.st_uid != 0 ||
        !(S_ISDIR(st.st_mode) || (S_ISREG(st.st_mode) && st.st_nlink == 1))) goto done;
    struct ownership_walk walk = { .uid = uid, .gid = gid, .device = root_device, .storage = storage };
    walk.storage_found = storage[0] == '/' && lstat(storage, &walk.storage_stat) == 0;
    if (clock_gettime(CLOCK_MONOTONIC, &walk.end) != 0) goto done;
    walk.end.tv_sec += 5;
    result = walk_ownership(&walk, fd, target, 0);
done:
    close(fd);
    return result;
}
#else
int64_t lando_state_repair_owner_v1(const char *root, const char *target, const char *storage,
        uint32_t uid, uint32_t gid, uint64_t device, uint64_t inode) {
    (void)root; (void)target; (void)storage; (void)uid; (void)gid; (void)device; (void)inode;
    return -1;
}
#endif

#define LANDO_STATE_HELD_KEYS 64
static LANDO_STATE_TLS uint64_t lando_state_held_keys[LANDO_STATE_HELD_KEYS];
static LANDO_STATE_TLS int32_t lando_state_held_count;

static uint64_t lando_state_key_hash(const unsigned char *key, size_t len) {
    uint64_t hash = 1469598103934665603ULL;
    for (size_t i = 0; i < len; i++) {
        hash ^= (uint64_t)key[i];
        hash *= 1099511628211ULL;
    }
    return hash;
}

int32_t lando_state_app_lock_enter_v1(const unsigned char *key, size_t len) {
    uint64_t hash = lando_state_key_hash(key, len);
    for (int32_t i = 0; i < lando_state_held_count; i++) {
        if (lando_state_held_keys[i] == hash) return 0;
    }
    if (lando_state_held_count >= LANDO_STATE_HELD_KEYS) return -1;
    lando_state_held_keys[lando_state_held_count++] = hash;
    return 1;
}

void lando_state_app_lock_leave_v1(const unsigned char *key, size_t len) {
    uint64_t hash = lando_state_key_hash(key, len);
    for (int32_t i = 0; i < lando_state_held_count; i++) {
        if (lando_state_held_keys[i] == hash) {
            lando_state_held_keys[i] = lando_state_held_keys[--lando_state_held_count];
            return;
        }
    }
}
