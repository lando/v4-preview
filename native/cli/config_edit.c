// Linux Landofile publication. No user-supplied filenames enter this boundary.
#define _GNU_SOURCE
#include <stddef.h>
#include <stdint.h>

#if defined(__linux__)
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <inttypes.h>
#include <linux/magic.h>
#include <stdio.h>
#include <string.h>
#include <sys/file.h>
#include <sys/stat.h>
#include <sys/vfs.h>
#include <unistd.h>

#include "ordinary.h"
#include "owned_root.h"
#include "../state/single_file.h"

// Shared with bundled Template publication. Returns zero for protected paths.
extern uint64_t lando_template_cwd_v1(uint8_t *out, size_t capacity);

#define ROOT_LIMIT 4096
#define FILE_LIMIT 65536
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
    size_t cwd_size = lando_template_cwd_v1((uint8_t *)cwd, sizeof(cwd));
    if (size < 2 || size > cwd_size || memcmp(root, cwd, size) ||
        (size != cwd_size && cwd[size] != '/'))
        return -1;
    cwd[size] = 0;
    int fd = lando_open_owned_project_dir(cwd);
    if (fd < 0) return -1;
    struct stat named, current;
    if (fstat(fd, &named) || stat(cwd, &current) || !identity(&named, &current)) {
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
        s->st_uid == geteuid() && !(s->st_mode & 07000) && lando_owner_writes(s) &&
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
                     !fstat(fd, &after) && stable(s, &after);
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

static size_t capture(int dir, uint8_t *out, size_t cap, struct source *base, struct source *overlay) {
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
    out[a.size] = 0;
    memcpy(out + a.size + 1, b.text, b.size);
    out[a.size + b.size + 1] = 0;
    memcpy(out + a.size + b.size + 2, id, (size_t)n);
    if (base) *base = a;
    if (overlay) *overlay = b;
    return a.size + b.size + 2 + (size_t)n;
}

struct config_edit {
    int dir;
    const uint8_t *root, *frame, *body;
    size_t root_size, frame_size, body_size;
    struct source base, overlay;
    int local;
};

static enum lando_publication unchanged(void *context) {
    struct config_edit *edit = context;
    uint8_t current[FRAME_LIMIT];
    if (!root_matches(edit->dir, edit->root, edit->root_size)) return LANDO_PUBLICATION_FAILED;
    size_t len = capture(edit->dir, current, sizeof(current), &edit->base, &edit->overlay);
    if (!root_matches(edit->dir, edit->root, edit->root_size)) return LANDO_PUBLICATION_FAILED;
    if (len != edit->frame_size || memcmp(edit->frame, current, len)) return LANDO_PUBLICATION_CHANGED;
    return LANDO_PUBLICATION_SAVED;
}

static int settled(void *context, int file) {
    struct config_edit *edit = context;
    int dir = edit->dir, proc = open_proc();
    if (proc < 0) return 0;
    struct source result = {0};
    struct stat staged;
    const char *name = edit->local ? local : canonical;
    int ok = root_matches(dir, edit->root, edit->root_size) && known_layers(dir) &&
             source_matches(dir, edit->local ? canonical : local, edit->local ? &edit->base : &edit->overlay) &&
             read_source(dir, proc, name, 0, &result) &&
             !fstat(file, &staged) && stable(&result.stat, &staged) &&
             result.size == edit->body_size && !memcmp(result.text, edit->body, result.size) &&
             source_matches(dir, name, &result) && root_matches(dir, edit->root, edit->root_size);
    return close(proc) == 0 && ok;
}

uint64_t lando_edit_observe_v1(const uint8_t *root, size_t size, uint8_t *out, size_t cap) {
    if (!lando_ordinary_process()) return 0;
    int dir = open_root(root, size);
    if (dir < 0) return 0;
    size_t len = flock(dir, LOCK_SH | LOCK_NB) == 0 ? capture(dir, out, cap, NULL, NULL) : 0;
    if (len && !root_matches(dir, root, size)) len = 0;
    close(dir);
    return len;
}

uint64_t lando_edit_commit_v1(const uint8_t *root, size_t size, const uint8_t *frame,
                              size_t len, const uint8_t *body, size_t bytes, uint64_t publish) {
    if (!lando_ordinary_process() || !len || len > FRAME_LIMIT || bytes > FILE_LIMIT ||
        publish > 2 || (bytes && memchr(body, 0, bytes)))
        return 0;
    int dir = open_root(root, size);
    if (dir < 0) return 0;
    struct config_edit edit = {
        .dir = dir, .root = root, .frame = frame, .body = body,
        .root_size = size, .frame_size = len, .body_size = bytes,
        .local = publish == 1,
    };
    enum lando_publication result = flock(dir, LOCK_EX | LOCK_NB)
        ? LANDO_PUBLICATION_FAILED : unchanged(&edit);
    if (publish && result == LANDO_PUBLICATION_SAVED) {
        const struct source *target = edit.local ? &edit.overlay : &edit.base;
        struct lando_single_file request = {
            .directory = dir, .name = edit.local ? local : canonical, .body = body, .length = bytes,
            .mode = target->stat.st_mode & 0777, .create_mode = 0600, .exact_create_mode = 1,
            .exists = target->present,
            .context = &edit, .check = unchanged, .settled = settled,
        };
        result = lando_publish_single_file(&request);
    }
    close(dir);
    return result;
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
