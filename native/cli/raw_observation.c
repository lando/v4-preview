// One bounded observation below an OS-opened, user-owned private working directory.
// The CLI can request absence or read one bounded private regular file.
#define _GNU_SOURCE
#include <stdint.h>
#include <stddef.h>
#include "ordinary.h"
#if defined(__linux__) && defined(__has_include)
#if __has_include(<linux/openat2.h>) && __has_include(<linux/capability.h>)
#include <errno.h>
#include <fcntl.h>
#include <linux/capability.h>
#include <linux/magic.h>
#include <sys/vfs.h>
#include <linux/openat2.h>
#include <stdio.h>
#include <string.h>
#include <sys/auxv.h>
#include <sys/stat.h>
#include <sys/syscall.h>
#include <unistd.h>
#if defined(SYS_openat2) && defined(SYS_capget)
#define RAW_LINUX

static int ordinary(void);

int lando_ordinary_process(void) {
    return ordinary();
}

static int ordinary(void) {
    struct __user_cap_header_struct header = { .version = _LINUX_CAPABILITY_VERSION_3 };
    struct __user_cap_data_struct caps[2] = {0};
    errno = 0;
    if (getauxval(AT_SECURE) || errno || !getuid() || getuid() != geteuid() ||
        !getgid() || getgid() != getegid() || syscall(SYS_capget, &header, caps)) return 0;
    return !(caps[0].permitted | caps[1].permitted);
}

static int ordinary_document(void) {
    uid_t real_user, effective_user, saved_user;
    gid_t real_group, effective_group, saved_group;
    return !getresuid(&real_user, &effective_user, &saved_user) &&
           !getresgid(&real_group, &effective_group, &saved_group) &&
           real_user == effective_user && real_user == saved_user &&
           real_group == effective_group && real_group == saved_group;
}

static int owned(int fd, struct stat *st) {
    return !fstat(fd, st) && S_ISDIR(st->st_mode) && st->st_uid == geteuid() &&
           !(st->st_mode & 0022) && (st->st_mode & S_IXUSR);
}

static int unchanged(int fd, const struct stat *before) {
    struct stat after;
    return owned(fd, &after) && before->st_dev == after.st_dev && before->st_ino == after.st_ino &&
           before->st_ctim.tv_sec == after.st_ctim.tv_sec && before->st_ctim.tv_nsec == after.st_ctim.tv_nsec &&
           before->st_mtim.tv_sec == after.st_mtim.tv_sec && before->st_mtim.tv_nsec == after.st_mtim.tv_nsec;
}

static int same_file(const struct stat *before, const struct stat *after) {
    return before->st_dev == after->st_dev && before->st_ino == after->st_ino &&
           before->st_uid == after->st_uid && before->st_gid == after->st_gid &&
           before->st_mode == after->st_mode && before->st_nlink == after->st_nlink &&
           before->st_size == after->st_size &&
           before->st_ctim.tv_sec == after->st_ctim.tv_sec &&
           before->st_ctim.tv_nsec == after->st_ctim.tv_nsec &&
           before->st_mtim.tv_sec == after->st_mtim.tv_sec &&
           before->st_mtim.tv_nsec == after->st_mtim.tv_nsec;
}

static int same_descriptor(int fd, const struct stat *before) {
    struct stat after;
    return !fstat(fd, &after) && same_file(before, &after);
}

// Reopen the checked inode via this process's kernel-generated fd link.
// Pin procfs first and reject mount crossings on the walk to self/fd.
static int reopen_pin(int pin) {
    int proc = open("/proc", O_PATH | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
    if (proc < 0) return -1;
    struct statfs fs;
    struct open_how how = { .flags = O_PATH | O_DIRECTORY | O_CLOEXEC,
        .resolve = RESOLVE_BENEATH | RESOLVE_NO_MAGICLINKS | RESOLVE_NO_XDEV };
    int fds = -1;
    if (!fstatfs(proc, &fs) && fs.f_type == PROC_SUPER_MAGIC)
        fds = syscall(SYS_openat2, proc, "self/fd", &how, sizeof(how));
    close(proc);
    if (fds < 0) return -1;

    char number[24];
    snprintf(number, sizeof(number), "%d", pin);
    int input = openat(fds, number, O_RDONLY | O_CLOEXEC | O_NONBLOCK | O_NOCTTY | O_NOATIME);
    close(fds);
    return input;
}

static int no_dropins(int dir) {
    struct stat entry;
    return fstatat(dir, "config.d", &entry, AT_SYMLINK_NOFOLLOW) == -1 && errno == ENOENT;
}

static size_t document(int dir, const char *name, const struct stat *entry,
                       uint8_t *out, size_t capacity) {
    if (!S_ISREG(entry->st_mode) || entry->st_uid != geteuid() || entry->st_nlink != 1 ||
        ((entry->st_mode & 07777) != 0600 && (entry->st_mode & 07777) != 0400) ||
        entry->st_size <= 0 || (uint64_t)entry->st_size > capacity) return 0;

    struct open_how how = { .flags = O_PATH | O_NOFOLLOW | O_CLOEXEC,
        .resolve = RESOLVE_BENEATH | RESOLVE_NO_SYMLINKS | RESOLVE_NO_XDEV };
    int pin = syscall(SYS_openat2, dir, name, &how, sizeof(how));
    if (pin < 0) return 0;
    int input = same_descriptor(pin, entry) ? reopen_pin(pin) : -1;
    size_t size = (size_t)entry->st_size;
    int ok = 0;
    if (input >= 0) {
        if (same_descriptor(input, entry)) {
            size_t pos = 0;
            while (pos < size) {
                ssize_t n = read(input, out + pos, size - pos);
                if (n <= 0) break;
                pos += (size_t)n;
            }
            uint8_t extra;
            struct stat after;
            ok = pos == size && read(input, &extra, 1) == 0 &&
                 same_descriptor(input, entry) && same_descriptor(pin, entry) &&
                 !fstatat(dir, name, &after, AT_SYMLINK_NOFOLLOW) && same_file(entry, &after);
        }
        if (close(input)) ok = 0;
    }
    return !close(pin) && ok ? size : 0;
}

// Only direct components. No retry using a weaker traversal primitive.
// Without an output buffer, only confirmed absence is a positive result.
static size_t observe(int dir, char *relative, uint8_t *out, size_t capacity) {
    struct stat before, entry;
    if (!owned(dir, &before)) return 0;
    char *next = strchr(relative, '/');
    if (next) *next++ = 0;
    if (!*relative || !strcmp(relative, ".") || !strcmp(relative, "..")) return 0;
    if (fstatat(dir, relative, &entry, AT_SYMLINK_NOFOLLOW))
        return !out && errno == ENOENT && unchanged(dir, &before);
    if (!next) {
        if (!out || !no_dropins(dir)) return 0;
        size_t size = document(dir, relative, &entry, out, capacity);
        return size && no_dropins(dir) && unchanged(dir, &before) ? size : 0;
    }
    if (!S_ISDIR(entry.st_mode)) return 0;
    struct open_how how = { .flags = O_PATH | O_DIRECTORY | O_CLOEXEC,
        .resolve = RESOLVE_BENEATH | RESOLVE_NO_SYMLINKS | RESOLVE_NO_XDEV };
    int child = syscall(SYS_openat2, dir, relative, &how, sizeof(how));
    if (child < 0) return 0;
    size_t result = unchanged(child, &entry) ? observe(child, next, out, capacity) : 0;
    if (out && result) {
        struct stat after;
        if (!same_descriptor(child, &entry) ||
            fstatat(dir, relative, &after, AT_SYMLINK_NOFOLLOW) ||
            !same_file(&entry, &after)) result = 0;
    }
    int closed = close(child);
    return !closed && unchanged(dir, &before) ? result : 0;
}

// A process may still hold cwd after an ancestor became inaccessible.
// Require the absolute discovery path to resolve to this same directory.
static int reachable(const char *cwd, const struct stat *base) {
    struct open_how how = { .flags = O_PATH | O_DIRECTORY | O_CLOEXEC,
                            .resolve = RESOLVE_NO_SYMLINKS };
    int named = syscall(SYS_openat2, AT_FDCWD, cwd, &how, sizeof(how));
    if (named < 0) return 0;
    int ok = unchanged(named, base);
    return !close(named) && ok;
}

static size_t observe_root(const uint8_t *root, size_t len, uint8_t *out, size_t capacity) {
    char cwd[1025], end[1025], relative[1025 + sizeof("/config.yml")];
    if (!root || !len || len > 1024 || memchr(root, 0, len) || !ordinary() ||
        !getcwd(cwd, sizeof(cwd)) || cwd[0] != '/') return 0;
    size_t n = strlen(cwd);
    if (n <= 1 || len < n || memcmp(root, cwd, n)) return 0;
    if (len == n) strcpy(relative, "config.yml");
    else {
        if (root[n] != '/' || len == n + 1) return 0;
        memcpy(relative, root + n + 1, len - n - 1);
        relative[len - n - 1] = 0;
        if (strchr(relative, '/') && strcmp(relative, ".config/lando")) return 0;
        strcat(relative, "/config.yml");
    }
    int dir = open(".", O_DIRECTORY | O_PATH | O_CLOEXEC);
    if (dir < 0) return 0;
    struct stat base;
    struct statfs fs;
    size_t result = 0;
    if (!fstatfs(dir, &fs) &&
        (fs.f_type == TMPFS_MAGIC || fs.f_type == EXT4_SUPER_MAGIC ||
         fs.f_type == XFS_SUPER_MAGIC || fs.f_type == BTRFS_SUPER_MAGIC) &&
        owned(dir, &base) && !(base.st_mode & 0077) && reachable(cwd, &base)) {
        result = observe(dir, relative, out, capacity);
        if (!reachable(cwd, &base) || !getcwd(end, sizeof(end)) || strcmp(cwd, end)) result = 0;
    }
    return !close(dir) ? result : 0;
}
#endif
#endif
#endif

uint64_t lando_raw_missing_v1(const uint8_t *root, size_t len) {
#ifdef RAW_LINUX
    return observe_root(root, len, NULL, 0);
#else
    (void)root;
    (void)len;
    return 0;
#endif
}

uint64_t lando_raw_document_v1(const uint8_t *root, size_t len, uint8_t *out, size_t capacity) {
    if (!out || !capacity) return 0;
#ifdef RAW_LINUX
    uint8_t data[256];
    size_t count = ordinary_document()
        ? observe_root(root, len, data, capacity < sizeof(data) ? capacity : sizeof(data)) : 0;
    memset(out, 0, capacity);
    if (count) memcpy(out, data, count);
    return count;
#else
    (void)root;
    (void)len;
    for (size_t i = 0; i < capacity; ++i) out[i] = 0;
    return 0;
#endif
}

#ifndef RAW_LINUX
int lando_ordinary_process(void) {
    return 0;
}
#endif
