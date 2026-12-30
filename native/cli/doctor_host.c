// A synchronous, single-invocation Linux descriptor loan.
#define _GNU_SOURCE
#include <stdint.h>
#include <stddef.h>
#if defined(__linux__)
#include "ordinary.h"
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <stdio.h>
#include <string.h>
#include <sys/stat.h>
#include <time.h>
#include <unistd.h>

static int root = -1, runtime = -1, podman = -1, app_scope;
static struct stat root_id, socket_id;
static char runtime_name[108];
static char root_name[PATH_MAX];

uint64_t lando_doctor_clock(void) {
    struct timespec now;
    if (clock_gettime(CLOCK_MONOTONIC, &now) != 0) return 0;
    return (uint64_t)now.tv_sec * 1000 + (uint64_t)now.tv_nsec / 1000000;
}

static int same(const struct stat *a, const struct stat *b) {
    return a->st_dev == b->st_dev && a->st_ino == b->st_ino;
}

static int absent(int fd, const char *name) {
    struct stat st;
    return fstatat(fd, name, &st, AT_SYMLINK_NOFOLLOW) != 0 && errno == ENOENT;
}

static int descriptor_name(int fd, char *out, size_t cap) {
    char link[64];
    snprintf(link, sizeof(link), "/proc/self/fd/%d", fd);
    ssize_t n = readlink(link, out, cap);
    if (n <= 0 || (size_t)n >= cap || out[0] != '/') return 0;
    out[n] = 0;
    return 1;
}

static int canonical_descriptor(int fd, const char *name) {
    char path[PATH_MAX];
    return descriptor_name(fd, path, sizeof(path)) && strcmp(path, name) == 0;
}

static int no_layers(int fd) {
    static const char *const names[] = {
        ".lando.base.yml", ".lando.base.ts", ".lando.dist.yml", ".lando.dist.ts",
        ".lando.upstream.yml", ".lando.upstream.ts", ".lando.yml", ".lando.ts",
        ".lando.local.yml", ".lando.local.ts", ".lando.user.yml", ".lando.user.ts",
    };
    for (size_t i = 0; i < sizeof(names) / sizeof(names[0]); ++i) {
        if (!absent(fd, names[i])) return 0;
    }
    return 1;
}

static int outside_app(void) {
    int fd = dup(root);
    if (fd < 0) return 0;
    for (unsigned i = 0; i <= 64; ++i) {
        if (!no_layers(fd)) break;
        struct stat stop;
        if (fstatat(fd, ".lando.stop", &stop, AT_SYMLINK_NOFOLLOW) == 0) {
            close(fd);
            return S_ISREG(stop.st_mode);
        }
        if (errno != ENOENT) break;
        int parent = openat(fd, "..", O_PATH | O_DIRECTORY | O_CLOEXEC);
        if (parent < 0) break;
        struct stat here, above;
        int ok = !fstat(fd, &here) && !fstat(parent, &above);
        close(fd);
        fd = parent;
        if (!ok) break;
        if (same(&here, &above)) { close(fd); return 1; }
    }
    close(fd);
    return 0;
}

static int socket_parent(void) {
    if (podman < 0) return runtime;
    struct stat held, named;
    if (fstat(podman, &held) ||
        fstatat(runtime, "podman", &named, AT_SYMLINK_NOFOLLOW) ||
        !same(&held, &named) || !S_ISDIR(named.st_mode) ||
        named.st_uid != geteuid() || (named.st_mode & 022)) return -1;
    return podman;
}

static const char *socket_leaf(void) {
    return podman < 0 ? "docker.sock" : "podman.sock";
}

uint64_t lando_doctor_check(uint64_t *ids, size_t n) {
    struct stat cwd, dir, current;
    int fd;
    if (n != 2 || root < 0 || runtime < 0 || stat(".", &cwd) ||
        !same(&root_id, &cwd) || !canonical_descriptor(root, root_name) ||
        lstat(root_name, &cwd) || !same(&root_id, &cwd) || (!app_scope && !outside_app())) return 0;
    fd = open(runtime_name, O_PATH | O_DIRECTORY | O_CLOEXEC | O_NOFOLLOW);
    if (fd < 0) return 0;
    int parent = socket_parent();
    int ok = parent >= 0 && canonical_descriptor(fd, runtime_name) && !fstat(fd, &dir) && !fstat(runtime, &current) && same(&dir, &current)
        && dir.st_uid == geteuid() && (dir.st_mode & 0777) == 0700
        && !fstatat(parent, socket_leaf(), &current, AT_SYMLINK_NOFOLLOW)
        && S_ISSOCK(current.st_mode) && current.st_uid == geteuid()
        && !(current.st_mode & 0007) && same(&socket_id, &current)
        && current.st_ctim.tv_sec == socket_id.st_ctim.tv_sec
        && current.st_ctim.tv_nsec == socket_id.st_ctim.tv_nsec;
    close(fd);
    if (!ok) return 0;
    ids[0] = root_id.st_dev;
    ids[1] = root_id.st_ino;
    return 1;
}

static void release(int *fd) {
    if (*fd >= 0) close(*fd);
    *fd = -1;
}

uint64_t lando_doctor_close(void) {
    release(&root);
    release(&podman);
    release(&runtime);
    app_scope = 0;
    return 1;
}

static uint64_t open_runtime(const uint8_t *name, size_t len, uint8_t *out, size_t cap,
                             int project, int use_podman) {
    char link[64], path[108];
    uint64_t ids[2];
    if (root >= 0 || !lando_ordinary_process() || len == 0 || len >= sizeof(runtime_name) ||
        name[0] != '/' || memchr(name, 0, len)) return 0;
    app_scope = project;
    memcpy(runtime_name, name, len);
    runtime_name[len] = 0;
    root = open(".", O_PATH | O_DIRECTORY | O_CLOEXEC);
    runtime = open(runtime_name, O_PATH | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
    if (root < 0 || runtime < 0 || fstat(root, &root_id) ||
        !descriptor_name(root, root_name, sizeof(root_name))) goto bad;
    if (use_podman) {
        podman = openat(runtime, "podman", O_PATH | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
        if (podman < 0) goto bad;
    }
    int parent = socket_parent();
    if (parent < 0 || fstatat(parent, socket_leaf(), &socket_id, AT_SYMLINK_NOFOLLOW)) goto bad;
    snprintf(link, sizeof(link), "/proc/self/fd/%d", parent);
    if (!lando_doctor_check(ids, 2)) goto bad;
    int size = snprintf(path, sizeof(path), "%s/%s", link, socket_leaf());
    if (size <= 0 || (size_t)size >= sizeof(path) || (size_t)size > cap) goto bad;
    memcpy(out, path, (size_t)size);
    return (uint64_t)size;
bad:
    lando_doctor_close();
    return 0;
}

uint64_t lando_doctor_open(const uint8_t *name, size_t len, uint8_t *out, size_t cap) {
    return open_runtime(name, len, out, cap, 0, 0);
}

// App info uses a separate entry and must bind the returned current root
// identity to its pinned canonical source before any transport can run.
uint64_t lando_app_info_open(const uint8_t *name, size_t len, uint8_t *out, size_t cap, uint8_t backend) {
    return backend > 1 ? 0 : open_runtime(name, len, out, cap, 1, backend);
}

#else
uint64_t lando_app_info_open(const uint8_t *name, size_t len, uint8_t *out, size_t cap, uint8_t backend) {
    (void)name; (void)len; (void)out; (void)cap; (void)backend; return 0;
}
uint64_t lando_doctor_open(const uint8_t *name, size_t len, uint8_t *out, size_t cap) {
    (void)name; (void)len; (void)out; (void)cap; return 0;
}
uint64_t lando_doctor_check(uint64_t *ids, size_t n) { (void)ids; (void)n; return 0; }
uint64_t lando_doctor_close(void) { return 0; }
uint64_t lando_doctor_clock(void) { return 0; }
#endif
