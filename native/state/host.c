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
int64_t lando_state_fd_owner_v1(int32_t fd) { (void)fd; return 0; }
int64_t lando_state_fd_dir_access_v1(int32_t fd, uint32_t mode, uint32_t *gid) {
    (void)fd; (void)gid;
    return lando_state_write_access_v1(mode, UINT32_MAX, UINT32_MAX, UINT32_MAX);
}
int64_t lando_state_consent_owner_v1(int32_t fd) { (void)fd; return -1; }
int64_t lando_state_consent_mode_v1(int32_t fd) { (void)fd; return -1; }
int64_t lando_state_managed_mode_v1(int32_t fd, uint32_t mode) { (void)fd; (void)mode; return -1; }
int64_t lando_state_account_v1(unsigned char *out, size_t cap) { (void)out; (void)cap; return -1; }
#else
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
int64_t lando_state_consent_owner_v1(int32_t fd) {
    return lando_state_fd_owner_v1(fd);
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
