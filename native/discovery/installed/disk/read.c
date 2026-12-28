// Linux fixture only. The harness pins a private temporary root at build time.
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <linux/openat2.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>
#include <sys/stat.h>
#include <sys/syscall.h>
#include <unistd.h>
#include "fixture.h"

static int beneath(int base, const char *path, int flags) {
    struct open_how how = {
        .flags = flags | O_CLOEXEC,
        .resolve = RESOLVE_NO_SYMLINKS | RESOLVE_BENEATH | RESOLVE_NO_XDEV
    };
    return syscall(SYS_openat2, base, path, &how, sizeof(how));
}

static int same_file(const struct stat *a, const struct stat *b) {
    return a->st_dev == b->st_dev && a->st_ino == b->st_ino &&
        a->st_size == b->st_size && a->st_ctim.tv_sec == b->st_ctim.tv_sec &&
        a->st_ctim.tv_nsec == b->st_ctim.tv_nsec;
}

static int fixture(void) {
    struct open_how how = { .flags = O_PATH | O_DIRECTORY | O_CLOEXEC,
                            .resolve = RESOLVE_NO_SYMLINKS };
    int root = syscall(SYS_openat2, AT_FDCWD, FIXTURE, &how, sizeof(how));
    if (root < 0) return -1;
    struct stat st, cwd;
    if (fstat(root, &st) == 0 && st.st_dev == FIXTURE_DEV && st.st_ino == FIXTURE_INO &&
        st.st_uid == geteuid() && !(st.st_mode & 077)) {
        int app = beneath(root, "synthetic app", O_PATH | O_DIRECTORY);
        if (app >= 0) {
            int ok = fstat(app, &st) == 0 && st.st_dev == APP_DEV && st.st_ino == APP_INO &&
                     stat(".", &cwd) == 0 && same_file(&st, &cwd);
            close(app);
            if (ok) return root;
        }
    }
    close(root);
    return -1;
}

// 0 unknown, 1 absent, otherwise length + 2. Never open a registry-provided path.
uint64_t fixture_read(uint64_t scope, const uint8_t *name, size_t len,
                      uint8_t *out, size_t capacity) {
    static const char *const roots[] = {"system/plugins", "data/plugins", "synthetic app/.lando/plugins"};
    if (scope >= 3 || len > 96 || (len && (!name || name[0] != '@'))) return 0;
    for (size_t i = 1; i < len; ++i) {
        uint8_t c = name[i];
        if (!(c >= 'a' && c <= 'z') && !(c >= '0' && c <= '9') && c != '-') return 0;
    }
    char path[160];
    int n = len ? snprintf(path, sizeof(path), "%s/%.*s/package.json", roots[scope], (int)len, (const char *)name)
                : snprintf(path, sizeof(path), "%s/registry.json", roots[scope]);
    if (n <= 0 || (size_t)n >= sizeof(path)) return 0;
    int root = fixture();
    if (root < 0) return 0;
    uint64_t result = 0;
    int fd = -1, probe = beneath(root, path, O_PATH);
    if (probe < 0) {
        if (errno == ENOENT && !len) result = 1;
        goto done;
    }
    struct stat before, after;
    if (fstat(probe, &before) || !S_ISREG(before.st_mode) || before.st_nlink != 1 ||
        before.st_uid != geteuid() || before.st_size < 0 || (uint64_t)before.st_size > capacity ||
        before.st_size > (len ? 16384 : 32768)) goto done;
    fd = beneath(root, path, O_RDONLY | O_NONBLOCK | O_NOCTTY | O_NOATIME);
    if (fd < 0 || fstat(fd, &after) || !same_file(&before, &after)) goto done;
    size_t used = 0;
    while (used < (size_t)before.st_size) {
        ssize_t got = read(fd, out + used, before.st_size - used);
        if (got <= 0) goto done;
        used += got;
    }
    uint8_t extra;
    if (read(fd, &extra, 1) == 0 && !fstat(fd, &after) && same_file(&before, &after)) result = used + 2;
done:
    if (fd >= 0) close(fd);
    if (probe >= 0) close(probe);
    close(root);
    return result;
}
