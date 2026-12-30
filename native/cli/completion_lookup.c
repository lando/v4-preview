// Linux completion reader. Reuse the reviewed openat2 and procfs helpers
// through internal headers. No descriptor or identity arrives over the CLI.
#define _GNU_SOURCE
#include <stddef.h>
#include <stdint.h>
#include <stdlib.h>
#include "pinned.h"
#include "ordinary.h"
#include "../state/private_write.h"

uint64_t lando_admit(void) {
#ifdef LANDO_HANDLES
    return lando_ordinary_process();
#else
    return 0;
#endif
}

#ifdef LANDO_HANDLES
#include <dirent.h>

static int local(int fd) {
    struct statfs fs;
    if (fstatfs(fd, &fs)) return 0;
    switch (fs.f_type) {
        case EXT4_SUPER_MAGIC:
        case TMPFS_MAGIC:
        case BTRFS_SUPER_MAGIC:
        case XFS_SUPER_MAGIC:
        case OVERLAYFS_SUPER_MAGIC: return 1;
        default: return 0;
    }
}

// Resolve each component from the namespace root. A sticky shared
// ancestor is allowed only under the same administrative owner as /.
enum directory_use { COMPLETION, PLUGIN_READ, PLUGIN_SYSTEM, PLUGIN_WRITE };

static int plugin_write_private(const struct stat *st) {
    return lando_state_write_access_v1(st->st_mode, st->st_gid, st->st_uid, st->st_uid) == LANDO_WRITE_PRIVATE;
}

static int walk_directories(const uint8_t *path, size_t len, int missing, enum directory_use use) {
    if (!path || len < 2 || len > 4095 || path[0] != '/' || path[len-1] == '/' ||
        memchr(path, 0, len) || !lando_admit()) return -1;
    char buf[4096];
    memcpy(buf, path, len);
    buf[len] = 0;
    int fd = lando_pin(AT_FDCWD, "/");
    struct stat root;
    if (fd < 0) return -1;
    if (fstat(fd, &root) || (root.st_mode & 022)) goto fail;
    for (char *part = buf+1; part;) {
        char *next = strchr(part, '/');
        if (next) *next++ = 0;
        if (!*part || !strcmp(part, ".") || !strcmp(part, "..")) goto fail;
        struct open_how how = {.flags = O_PATH | O_DIRECTORY | O_CLOEXEC,
                                .resolve = RESOLVE_BENEATH | RESOLVE_NO_SYMLINKS};
        int child = syscall(SYS_openat2, fd, part, &how, sizeof(how));
        if (child < 0 && errno == ENOENT && use == PLUGIN_WRITE) {
            if (mkdirat(fd, part, 0700) && errno != EEXIST) goto fail;
            int parent = openat(fd, ".", O_RDONLY | O_DIRECTORY | O_CLOEXEC);
            if (parent < 0) goto fail;
            int synced = fsync(parent);
            close(parent);
            if (synced) goto fail;
            child = syscall(SYS_openat2, fd, part, &how, sizeof(how));
        }
        if (child < 0) {
            if (missing && errno == ENOENT) return fd;
            goto fail;
        }
        close(fd);
        fd = child;
        struct stat st;
        if (!local(fd) || fstat(fd, &st)) goto fail;
        int admin = st.st_uid == root.st_uid || st.st_uid == 0;
        if (!admin && st.st_uid != geteuid()) goto fail;
        int private = use != COMPLETION && st.st_uid == geteuid()
            ? plugin_write_private(&st) : !(st.st_mode & 022);
        if (!private && !(admin && (st.st_mode & S_ISVTX))) goto fail;
        if (!next && (missing || (use != PLUGIN_SYSTEM && st.st_uid != geteuid()) || !private)) goto fail;
        part = next;
    }
    return fd;
fail:
    close(fd);
    return -1;
}

static int walk(const uint8_t *path, size_t len, int missing) {
    return walk_directories(path, len, missing, COMPLETION);
}

static int owned_dir(int parent, const char *leaf) {
    int fd = lando_pin(parent, leaf);
    if (fd < 0) return -1;
    struct stat st;
    if (!fstat(fd, &st) && S_ISDIR(st.st_mode) && st.st_uid == geteuid() &&
        !(st.st_mode & 022)) return fd;
    close(fd);
    return -1;
}

static int record(const uint8_t *cache, size_t len, const char *bucket, struct stat *st) {
    int dir = walk(cache, len, 0);
    if (dir < 0) return -1;
    int apps = owned_dir(dir, "apps");
    close(dir);
    if (apps < 0) return -1;
    int app = owned_dir(apps, bucket);
    close(apps);
    if (app < 0) return -1;
    int file = lando_pin(app, "commands.bin");
    close(app);
    if (file < 0) return -1;
    if (!fstat(file, st) && S_ISREG(st->st_mode) && st->st_nlink == 1 &&
        st->st_uid == geteuid() && !(st->st_mode & 022) &&
        ((st->st_mode & 07777) == 0600 || (st->st_mode & 07777) == 0644) &&
        st->st_size > 0 && st->st_size <= 1048576) return file;
    close(file);
    return -1;
}
#endif

uint64_t lando_directory(const uint8_t *path, size_t len, uint64_t missing) {
#ifdef LANDO_HANDLES
    int fd = walk(path, len, missing != 0);
    if (fd < 0) return 0;
    close(fd);
    return 1;
#else
    (void)path; (void)len; (void)missing;
    return 0;
#endif
}

uint64_t lando_cache_slot_safe(const uint8_t *path, size_t len) {
#ifdef LANDO_HANDLES
    int dir = walk(path, len, 0);
    if (dir < 0) return 0;
    struct stat leaf;
    int safe = fstatat(dir, "commands.bin", &leaf, AT_SYMLINK_NOFOLLOW)
        ? errno == ENOENT
        : S_ISREG(leaf.st_mode) && leaf.st_uid == geteuid() && leaf.st_nlink == 1 && !(leaf.st_mode & 022);
    close(dir);
    return safe;
#else
    (void)path; (void)len;
    return 0;
#endif
}

uint64_t lando_tooling(const uint8_t *cache, size_t len, const uint8_t *key, size_t n,
                       uint8_t *out, size_t capacity) {
#ifdef LANDO_HANDLES
    if (!key || n != 12 || !out) return 0;
    char bucket[] = "tooling-000000000000";
    for (size_t i = 0; i < n; i++) {
        if (!(key[i] >= '0' && key[i] <= '9') && !(key[i] >= 'a' && key[i] <= 'f')) return 0;
        bucket[8+i] = key[i];
    }
    struct stat before, after;
    int file = record(cache, len, bucket, &before);
    if (file < 0) return 0;
    size_t size = before.st_size;
    int ok = size <= capacity && lando_read_pin(file, out, size, &before);
    if (ok) {
        int again = record(cache, len, bucket, &after);
        ok = again >= 0 && lando_equal(&before, &after);
        if (again >= 0) close(again);
    }
    close(file);
    return ok ? size : 0;
#else
    (void)cache; (void)len; (void)key; (void)n; (void)out; (void)capacity;
    return 0;
#endif
}


#ifdef LANDO_HANDLES
static int source_layers_absent(int dir, int nested, int app_registry) {
    static const char *const markers[] = {
        ".lando.base.yml", ".lando.base.ts", ".lando.dist.yml", ".lando.dist.ts",
        ".lando.upstream.yml", ".lando.upstream.ts", ".lando.ts",
        ".lando.local.yml", ".lando.local.ts", ".lando.user.yml", ".lando.user.ts",
        ".lando.lock.yml", "package.json", ".yarnrc.yml"
    };
    struct stat st;
    for (size_t i = 0; i < sizeof(markers) / sizeof(markers[0]); i++) {
        if (!fstatat(dir, markers[i], &st, AT_SYMLINK_NOFOLLOW) || errno != ENOENT)
            return 0;
    }
    if (!app_registry && (!fstatat(dir, ".lando", &st, AT_SYMLINK_NOFOLLOW) || errno != ENOENT)) return 0;
    if (nested && (!fstatat(dir, ".lando.yml", &st, AT_SYMLINK_NOFOLLOW) ||
                   errno != ENOENT ||
                   !fstatat(dir, ".lando.stop", &st, AT_SYMLINK_NOFOLLOW) ||
                   errno != ENOENT)) return 0;
    return 1;
}

static int source_absent(int dir, int nested) {
    return source_layers_absent(dir, nested, 0);
}

static int source_dir(int fd, struct stat *st) {
    return fd >= 0 && !fstat(fd, st) && S_ISDIR(st->st_mode) &&
           st->st_uid == geteuid() && !(st->st_mode & 022);
}

static int cwd_matches(const char *path, const struct stat *before) {
    char current[4096];
    struct stat st;
    return getcwd(current, sizeof(current)) && !strcmp(path, current) &&
           !stat(".", &st) && lando_equal(before, &st);
}

static void wire_u64(uint8_t *out, uint64_t n) {
    for (size_t i = 0; i < 8; i++, n >>= 8) out[i] = (uint8_t)n;
}
#endif

uint64_t lando_source(const uint8_t *root, size_t len, uint8_t *out, size_t capacity) {
#ifdef LANDO_HANDLES
    enum { header = 40 };
    char cwd[4096];
    if (!out || capacity <= header || !root || len < 2 || len >= sizeof(cwd) ||
        !lando_admit() || !getcwd(cwd, sizeof(cwd)) || strlen(cwd) < len ||
        memcmp(cwd, root, len)) return 0;
    const char *child = NULL;
    if (cwd[len]) {
        if (cwd[len] != '/' || !cwd[len+1] || strchr(cwd+len+1, '/')) return 0;
        child = cwd + len + 1;
    }

    int dir = walk(root, len, 0);
    int nested = -1, file = -1, current = -1, next = -1;
    uint64_t length = 0;
    struct stat base, working, before, after;
    if (!source_dir(dir, &base)) goto done;
    working = base;
    if (child) {
        nested = owned_dir(dir, child);
        if (!source_dir(nested, &working) || !source_absent(nested, 1)) goto done;
    }
    if (!cwd_matches(cwd, &working) || !source_absent(dir, 0)) goto done;
    file = lando_pin(dir, ".lando.yml");
    if (file < 0 || fstat(file, &before) || !S_ISREG(before.st_mode) ||
        before.st_nlink != 1 || before.st_uid != geteuid() || (before.st_mode & 022) ||
        before.st_size <= 0 || before.st_size > 1048576 ||
        (uint64_t)before.st_size > capacity - header) goto done;
    if (before.st_mtim.tv_sec < 0 ||
        (uint64_t)before.st_mtim.tv_sec > (UINT64_MAX - 999999999) / 1000000000) goto done;
    uint64_t stamp = (uint64_t)before.st_mtim.tv_sec * 1000000000 + before.st_mtim.tv_nsec;
    if (!stamp || !lando_read_pin(file, out + header, before.st_size, &before)) goto done;

    current = walk(root, len, 0);
    if (!source_dir(current, &after) || !lando_equal(&base, &after) ||
        !source_absent(current, 0)) goto done;
    if (child) {
        next = owned_dir(current, child);
        if (!source_dir(next, &after) || !lando_equal(&working, &after) ||
            !source_absent(next, 1)) goto done;
    }
    int again = lando_pin(current, ".lando.yml");
    int ok = again >= 0 && !fstat(again, &after) && lando_equal(&before, &after);
    if (again >= 0) close(again);
    if (!ok || !cwd_matches(cwd, &working) ||
        !source_dir(current, &after) || !lando_equal(&base, &after)) goto done;

    wire_u64(out, stamp);
    wire_u64(out + 8, base.st_dev);
    wire_u64(out + 16, base.st_ino);
    wire_u64(out + 24, before.st_dev);
    wire_u64(out + 32, before.st_ino);
    length = header + (uint64_t)before.st_size;
done:
    if (next >= 0) close(next);
    if (current >= 0) close(current);
    if (file >= 0) close(file);
    if (nested >= 0) close(nested);
    if (dir >= 0) close(dir);
    return length;
#else
    (void)root; (void)len; (void)out; (void)capacity;
    return 0;
#endif
}

#include "installed_registry.h"
