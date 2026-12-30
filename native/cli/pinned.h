#ifndef LANDO_PINNED_H
#define LANDO_PINNED_H

// Include only after the translation unit enables GNU extensions.
#include <stdint.h>

#if defined(__linux__) && !defined(LANDO_NO_HANDLES) && defined(__has_include)
#if __has_include(<linux/openat2.h>) && __has_include(<linux/magic.h>)
#define LANDO_LINUX_HEADERS 1
#endif
#endif

#ifdef LANDO_LINUX_HEADERS
#include <errno.h>
#include <fcntl.h>
#include <linux/magic.h>
#include <linux/openat2.h>
#include <stdio.h>
#include <string.h>
#include <sys/stat.h>
#include <sys/syscall.h>
#include <sys/vfs.h>
#include <unistd.h>

#ifdef SYS_openat2
#define LANDO_HANDLES 1

static inline int lando_equal(const struct stat *a, const struct stat *b) {
    return a->st_dev == b->st_dev && a->st_ino == b->st_ino && a->st_size == b->st_size &&
           a->st_ctim.tv_sec == b->st_ctim.tv_sec && a->st_ctim.tv_nsec == b->st_ctim.tv_nsec &&
           a->st_mtim.tv_sec == b->st_mtim.tv_sec && a->st_mtim.tv_nsec == b->st_mtim.tv_nsec;
}

static inline int lando_pin(int dir, const char *path) {
    struct open_how how = { .flags = O_PATH | O_CLOEXEC, .resolve = RESOLVE_NO_SYMLINKS };
    if (dir != AT_FDCWD) how.resolve |= RESOLVE_BENEATH | RESOLVE_NO_XDEV;
    return syscall(SYS_openat2, dir, path, &how, sizeof(how));
}

// Reopen the already checked regular inode, never a possibly substituted
// device or FIFO at the old pathname. No directory listing or readlink.
static inline int lando_read_pin(int fd, uint8_t *out, size_t size, const struct stat *before) {
    int dir = open("/proc/self/fd", O_PATH | O_DIRECTORY | O_CLOEXEC);
    if (dir < 0) return 0;
    struct statfs fs;
    char number[24];
    snprintf(number, sizeof(number), "%d", fd);
    int input = -1;
    if (!fstatfs(dir, &fs) && fs.f_type == PROC_SUPER_MAGIC)
        input = openat(dir, number, O_RDONLY | O_CLOEXEC | O_NONBLOCK | O_NOCTTY | O_NOATIME);
    close(dir);
    if (input < 0) return 0;
    struct stat st;
    int ok = 0;
    if (fstat(input, &st) || !lando_equal(&st, before)) goto done;
    for (size_t pos = 0; pos < size;) {
        ssize_t n = read(input, out + pos, size - pos);
        if (n <= 0) goto done;
        pos += n;
    }
    uint8_t extra;
    ok = read(input, &extra, 1) == 0 && !fstat(input, &st) && lando_equal(&st, before);
done:
    close(input);
    return ok;
}

#endif
#endif
#endif
