// Narrow Linux authored config edits. No user-supplied filenames enter this boundary.
#define _GNU_SOURCE
#include <stddef.h>
#include <stdint.h>

#if defined(__linux__)
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <inttypes.h>
#include <linux/magic.h>
#include <linux/openat2.h>
#include <stdio.h>
#include <string.h>
#include <sys/file.h>
#include <sys/random.h>
#include <sys/stat.h>
#include <sys/syscall.h>
#include <sys/vfs.h>
#include <unistd.h>

#include "ordinary.h"

// Shared with bundled Template publication. Returns zero for protected paths.
extern uint64_t lando_template_cwd_v1(uint8_t *out, size_t capacity);

#define ROOT_LIMIT 4096
#define FILE_LIMIT 4096
#define FRAME_LIMIT (2 * FILE_LIMIT + 1024)
static const char canonical[] = ".lando.yml";
static const char local[] = ".lando.local.yml";

struct source {
    struct stat stat;
    size_t size;
    char text[FILE_LIMIT];
    int present;
};

static int identity(const struct stat *a, const struct stat *b) {
    return a->st_dev == b->st_dev && a->st_ino == b->st_ino &&
           a->st_mode == b->st_mode && a->st_uid == b->st_uid;
}

static int stable(const struct stat *a, const struct stat *b) {
    return identity(a, b) && a->st_nlink == b->st_nlink && a->st_gid == b->st_gid &&
           a->st_size == b->st_size && a->st_mtim.tv_sec == b->st_mtim.tv_sec &&
           a->st_mtim.tv_nsec == b->st_mtim.tv_nsec && a->st_ctim.tv_sec == b->st_ctim.tv_sec &&
           a->st_ctim.tv_nsec == b->st_ctim.tv_nsec;
}

static int open_root(const uint8_t *root, size_t size) {
    char cwd[ROOT_LIMIT];
    if (size <= 5 || size >= sizeof(cwd) || memcmp(root, "/tmp/", 5) ||
        lando_template_cwd_v1((uint8_t *)cwd, sizeof(cwd)) != size || memcmp(root, cwd, size))
        return -1;
    struct open_how how = { .flags = O_RDONLY | O_DIRECTORY | O_CLOEXEC,
                            .resolve = RESOLVE_NO_SYMLINKS };
    int fd = syscall(SYS_openat2, AT_FDCWD, cwd, &how, sizeof(how));
    if (fd < 0) return -1;
    struct stat named, current;
    struct statfs fs;
    if (fstat(fd, &named) || stat(".", &current) || !identity(&named, &current) ||
        (named.st_mode & 07777) != 0700 || named.st_uid != geteuid() ||
        fstatfs(fd, &fs) ||
        (fs.f_type != TMPFS_MAGIC && fs.f_type != EXT4_SUPER_MAGIC &&
         fs.f_type != XFS_SUPER_MAGIC && fs.f_type != BTRFS_SUPER_MAGIC)) {
        close(fd);
        return -1;
    }
    return fd;
}

static int root_matches(int dir, const uint8_t *root, size_t size) {
    struct stat a, b;
    int named = open_root(root, size);
    if (named < 0) return 0;
    int ok = !fstat(dir, &a) && !fstat(named, &b) && identity(&a, &b);
    close(named);
    return ok;
}

static int known_layers(int dir) {
    int scan = openat(dir, ".", O_RDONLY | O_DIRECTORY | O_CLOEXEC);
    if (scan < 0) return 0;
    DIR *entries = fdopendir(scan);
    if (!entries) {
        close(scan);
        return 0;
    }
    int ok = 0;
    for (size_t i = 0; i < 4096; ++i) {
        errno = 0;
        struct dirent *entry = readdir(entries);
        if (!entry) {
            ok = errno == 0;
            break;
        }
        const char *name = entry->d_name;
        if (!strncmp(name, ".env", 4) ||
            (!strncmp(name, ".lando", 6) && strcmp(name, canonical) && strcmp(name, local)))
            break;
    }
    return closedir(entries) == 0 && ok;
}

static int open_proc(void) {
    int proc = open("/proc/self/fd", O_PATH | O_DIRECTORY | O_CLOEXEC);
    struct statfs fs;
    if (proc >= 0 && (fstatfs(proc, &fs) || fs.f_type != PROC_SUPER_MAGIC)) {
        close(proc);
        return -1;
    }
    return proc;
}

static int source_matches(int dir, const char *name, const struct source *src) {
    struct stat named;
    int status = fstatat(dir, name, &named, AT_SYMLINK_NOFOLLOW);
    return src->present ? !status && stable(&src->stat, &named) : status && errno == ENOENT;
}

static int read_source(int dir, int proc, const char *name, int optional, struct source *out) {
    int pin = openat(dir, name, O_PATH | O_NOFOLLOW | O_CLOEXEC);
    if (pin < 0) return optional && errno == ENOENT;
    out->present = 1;
    struct stat *s = &out->stat;
    int ok = 0;
    if (!fstat(pin, s) && S_ISREG(s->st_mode) && s->st_nlink == 1 &&
        s->st_uid == geteuid() && !(s->st_mode & 07022) &&
        (!optional || (s->st_mode & 0777) == 0600) &&
        s->st_size >= 0 && s->st_size <= FILE_LIMIT) {
        char path[32];
        snprintf(path, sizeof(path), "%d", pin);
        int fd = openat(proc, path, O_RDONLY | O_CLOEXEC);
        if (fd >= 0) {
            out->size = (size_t)s->st_size;
            size_t offset = 0;
            struct stat after;
            if (!fstat(fd, &after) && stable(s, &after)) {
                while (offset < out->size) {
                    ssize_t n = read(fd, out->text + offset, out->size - offset);
                    if (n <= 0) break;
                    offset += (size_t)n;
                }
                ok = offset == out->size && !memchr(out->text, 0, offset) &&
                     !memchr(out->text, '|', offset) && !fstat(fd, &after) && stable(s, &after);
            }
            if (close(fd)) ok = 0;
        }
    }
    return close(pin) == 0 && ok;
}

static int witness(char *out, size_t size, const struct source *src) {
    const struct stat *s = &src->stat;
    if (!src->present) return snprintf(out, size, "-");
    return snprintf(out, size, "%ju:%ju:%ju:%ju:%ju:%jd:%jd:%ld:%jd:%ld",
                    (uintmax_t)s->st_dev, (uintmax_t)s->st_ino, (uintmax_t)s->st_mode,
                    (uintmax_t)s->st_uid, (uintmax_t)s->st_gid, (intmax_t)s->st_size,
                    (intmax_t)s->st_mtim.tv_sec, s->st_mtim.tv_nsec,
                    (intmax_t)s->st_ctim.tv_sec, s->st_ctim.tv_nsec);
}

static size_t capture(int dir, uint8_t *out, size_t cap, int *present, struct source *base) {
    struct stat root;
    struct source a = {0}, b = {0};
    if (!known_layers(dir) || fstat(dir, &root)) return 0;
    int proc = open_proc();
    if (proc < 0) return 0;
    int ok = read_source(dir, proc, canonical, 0, &a) && read_source(dir, proc, local, 1, &b);
    if (close(proc) || !ok || !known_layers(dir) ||
        !source_matches(dir, canonical, &a) || !source_matches(dir, local, &b)) return 0;
    char x[256], y[256], id[600];
    int nx = witness(x, sizeof(x), &a), ny = witness(y, sizeof(y), &b);
    if (nx < 0 || (size_t)nx >= sizeof(x) || ny < 0 || (size_t)ny >= sizeof(y)) return 0;
    int n = snprintf(id, sizeof(id), "%ju:%ju:%s:%s",
                     (uintmax_t)root.st_dev, (uintmax_t)root.st_ino, x, y);
    if (n < 0 || (size_t)n >= sizeof(id) || a.size + b.size + 2 + (size_t)n > cap) return 0;
    memcpy(out, a.text, a.size);
    out[a.size] = '|';
    memcpy(out + a.size + 1, b.text, b.size);
    out[a.size + b.size + 1] = '|';
    memcpy(out + a.size + b.size + 2, id, (size_t)n);
    *present = b.present;
    if (base) *base = a;
    return a.size + b.size + 2 + (size_t)n;
}

static int unchanged(int dir, const uint8_t *root, size_t size,
                     const uint8_t *frame, size_t len, int *present, struct source *base) {
    uint8_t current[FRAME_LIMIT];
    return root_matches(dir, root, size) && capture(dir, current, sizeof(current), present, base) == len &&
           memcmp(frame, current, len) == 0 && root_matches(dir, root, size);
}

static int link_staged(int proc, int file, int dir, const char *name) {
    char fd[32];
    snprintf(fd, sizeof(fd), "%d", file);
    return linkat(proc, fd, dir, name, AT_SYMLINK_FOLLOW) == 0;
}

static int staged_name(int dir, const char *name, int file) {
    struct stat named, temp;
    return !fstatat(dir, name, &named, AT_SYMLINK_NOFOLLOW) &&
           !fstat(file, &temp) && identity(&named, &temp);
}

uint64_t lando_edit_observe_v1(const uint8_t *root, size_t size, uint8_t *out, size_t cap) {
    if (!lando_ordinary_process()) return 0;
    int dir = open_root(root, size);
    if (dir < 0) return 0;
    int present;
    size_t len = flock(dir, LOCK_SH | LOCK_NB) == 0 ? capture(dir, out, cap, &present, NULL) : 0;
    if (len && !root_matches(dir, root, size)) len = 0;
    close(dir);
    return len;
}

uint64_t lando_edit_commit_v1(const uint8_t *root, size_t size, const uint8_t *frame,
                              size_t len, const uint8_t *body, size_t bytes, uint64_t publish) {
    if (!lando_ordinary_process() || !len || len > FRAME_LIMIT || bytes > FILE_LIMIT ||
        publish > 1 || (bytes && (memchr(body, 0, bytes) || memchr(body, '|', bytes))))
        return 0;
    int dir = open_root(root, size);
    if (dir < 0) return 0;
    int success = 0, present = 0, file = -1, proc = -1, linked = 0;
    char name[64];
    struct source base;
    if (flock(dir, LOCK_EX | LOCK_NB) || !unchanged(dir, root, size, frame, len, &present, &base))
        goto done;
    if (!publish) {
        success = 1;
        goto done;
    }
    proc = open_proc();
    if (proc < 0) goto done;
    file = openat(dir, ".", O_TMPFILE | O_WRONLY | O_CLOEXEC, 0600);
    if (file < 0 || fchmod(file, 0600)) goto done;
    for (size_t offset = 0; offset < bytes;) {
        ssize_t n = write(file, body + offset, bytes - offset);
        if (n <= 0) goto done;
        offset += (size_t)n;
    }
    if (fsync(file)) goto done;
    if (present) {
        uint64_t nonce;
        if (getrandom(&nonce, sizeof(nonce), GRND_NONBLOCK) != sizeof(nonce)) goto done;
        snprintf(name, sizeof(name), ".config-edit-%016" PRIx64, nonce);
        if (!link_staged(proc, file, dir, name)) goto done;
        linked = 1;
    }
    if (!unchanged(dir, root, size, frame, len, &present, &base)) goto done;
    if (linked) {
        // The directory lock coordinates native edits. Linux has no inode CAS
        // for rename, so another same-UID writer can race this final check.
        if (!staged_name(dir, name, file) || renameat(dir, name, dir, local)) goto done;
        linked = 0;
    } else if (!link_staged(proc, file, dir, local)) goto done;

    // From this point publication happened. A failed sync or verification is
    // uncertain settlement, never a refusal or a reason to undo publication.
    success = 2;
    int synced = fsync(dir) == 0;
    struct source result = {0};
    struct stat staged, former;
    if (synced && root_matches(dir, root, size) && known_layers(dir) &&
        source_matches(dir, canonical, &base) &&
        read_source(dir, proc, local, 1, &result) && result.present &&
        !fstat(file, &staged) && stable(&result.stat, &staged) &&
        result.size == bytes && !memcmp(result.text, body, bytes) &&
        source_matches(dir, local, &result) &&
        (!present || (fstatat(dir, name, &former, AT_SYMLINK_NOFOLLOW) && errno == ENOENT)) &&
        root_matches(dir, root, size)) success = 1;
done:
    if (linked && staged_name(dir, name, file)) unlinkat(dir, name, 0);
    if (proc >= 0) close(proc);
    if (file >= 0) close(file);
    close(dir);
    return success;
}
#else
uint64_t lando_edit_observe_v1(const uint8_t *root, size_t size, uint8_t *out, size_t cap) {
    (void)root; (void)size; (void)out; (void)cap;
    return 0;
}
uint64_t lando_edit_commit_v1(const uint8_t *root, size_t size, const uint8_t *frame,
                              size_t len, const uint8_t *body, size_t bytes, uint64_t publish) {
    (void)root; (void)size; (void)frame; (void)len; (void)body; (void)bytes; (void)publish;
    return 0;
}
#endif
