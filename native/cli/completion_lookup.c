// Linux completion reader. Reuse the reviewed openat2 and procfs helpers
// through internal headers. No descriptor or identity arrives over the CLI.
#define _GNU_SOURCE
#include <stddef.h>
#include <stdint.h>
#include <stdlib.h>
#include "../discovery/installed/handles/pinned.h"
#include "ordinary.h"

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
        // Plugin roots can live under group projects. Every component is
        // owner-checked; neither the store nor its parent may be shared.
        int project = use != COMPLETION && next && strchr(next, '/') &&
            st.st_uid == geteuid() && st.st_gid == getegid() && !(st.st_mode & 002);
        if ((st.st_mode & 022) && !(admin && (st.st_mode & S_ISVTX)) && !project) goto fail;
        if (!next && (missing || (use != PLUGIN_SYSTEM && st.st_uid != geteuid()) || (st.st_mode & 022))) goto fail;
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

#ifdef LANDO_HANDLES
static int same_dir(int a, int b) {
    struct stat x, y;
    return a >= 0 && b >= 0 && !fstat(a, &x) && !fstat(b, &y) &&
        x.st_dev == y.st_dev && x.st_ino == y.st_ino;
}

// Return a pinned private directory, a confirmed missing child, or refusal.
static int cache_child(int parent, const char *leaf, int writing) {
    int fd = lando_pin(parent, leaf);
    if (fd < 0) return errno == ENOENT ? -2 : -1;
    struct stat s;
    if (!fstat(fd, &s) && S_ISDIR(s.st_mode) && s.st_uid == geteuid() &&
        (writing ? (s.st_mode & 07777) == 0700 : !(s.st_mode & 022))) return fd;
    close(fd);
    return -1;
}

static int source_matches(const uint8_t *root, size_t root_len,
                          const uint8_t *source, size_t size, const uint8_t *identity,
                          uint64_t modified, uint8_t *check) {
    if (lando_source(root, root_len, check, size + 40) != size + 40 ||
        memcmp(check + 40, source, size)) return 0;
    uint8_t stamp[8];
    wire_u64(stamp, modified);
    if (memcmp(check, stamp, 8)) return 0;
    const char hex[] = "0123456789abcdef";
    for (size_t i = 0; i < 32; i++) {
        unsigned b = check[8+i];
        if (identity[2*i] != hex[b >> 4] || identity[2*i+1] != hex[b & 15]) return 0;
    }
    return 1;
}
#endif

#ifdef LANDO_HANDLES
static int cache_parent(const uint8_t *cache, size_t len, char path[4096], char **name) {
    if (!cache || len < 3 || len > 4095 || cache[0] != '/' || memchr(cache, 0, len)) return -1;
    memcpy(path, cache, len);
    path[len] = 0;
    char *leaf = strrchr(path, '/');
    if (leaf == path || !leaf[1] || !strcmp(leaf + 1, ".") || !strcmp(leaf + 1, "..")) return -1;
    *leaf++ = 0;
    *name = leaf;
    return walk((const uint8_t *)path, strlen(path), 0);
}

enum Slot { CONFLICT, MISSING, CURRENT };

static enum Slot cache_slot(const uint8_t *cache, size_t len, const char *bucket,
                            const uint8_t *body, size_t size, int writing) {
    char path[4096], *leaf;
    int dir = cache_parent(cache, len, path, &leaf);
    if (dir < 0) return CONFLICT;
    const char *parts[] = {leaf, "apps", bucket};
    for (size_t i = 0; i < 3; i++) {
        int child = cache_child(dir, parts[i], writing);
        close(dir);
        if (child < 0) return child == -2 ? MISSING : CONFLICT;
        dir = child;
    }
    int file = lando_pin(dir, "commands.bin");
    if (file < 0) {
        enum Slot state = errno == ENOENT ? MISSING : CONFLICT;
        close(dir);
        return state;
    }
    struct stat before, after;
    enum Slot state = CONFLICT;
    if (!fstat(file, &before) && S_ISREG(before.st_mode) && before.st_uid == geteuid() &&
        before.st_nlink == 1 && !(before.st_mode & 022)) {
        if ((before.st_mode & 07777) == 0600 && before.st_size == (off_t)size) {
            uint8_t *data = malloc(size);
            if (data && lando_read_pin(file, data, size, &before) && !memcmp(data, body, size) &&
                !fstatat(dir, "commands.bin", &after, AT_SYMLINK_NOFOLLOW) &&
                lando_equal(&before, &after)) state = CURRENT;
            free(data);
        }
        if (state != CURRENT && writing) state = MISSING;
    }
    close(file);
    close(dir);
    return state;
}

static int create_slot(const uint8_t *cache, size_t len, const char *bucket,
                       const uint8_t *root, size_t root_len, const uint8_t *source, size_t size,
                       const uint8_t *identity, uint64_t modified, const uint8_t *body, size_t body_len) {
    char path[4096], *leaf;
    int parent = cache_parent(cache, len, path, &leaf);
    if (parent < 0) return 0;
    const char *parts[] = {leaf, "apps", bucket};
    int dirs[] = {-1, -1, -1};
    int file = -1, proc = -1, ok = 0;
    uint8_t *check = malloc(size + 40);
    if (!check) goto done;
    int deepest = parent;
    size_t existing = 0;
    for (; existing < 3; existing++) {
        int next = cache_child(deepest, parts[existing], 1);
        if (next == -2) break;
        if (next < 0) goto done;
        dirs[existing] = deepest = next;
    }
    struct stat st;
    int replace = 0;
    if (existing == 3) {
        if (fstatat(deepest, "commands.bin", &st, AT_SYMLINK_NOFOLLOW)) {
            if (errno != ENOENT) goto done;
        } else if (!S_ISREG(st.st_mode) || st.st_uid != geteuid() || st.st_nlink != 1 ||
                   (st.st_mode & 022)) {
            goto done;
        } else {
            replace = 1;
        }
    }
    if (!source_matches(root, root_len, source, size, identity, modified, check)) goto done;

    // Keep bytes unnamed until the final no-replace publication. The procfs
    // fd link permits publishing the unnamed inode without elevated caps.
    proc = open("/proc/self/fd", O_PATH | O_DIRECTORY | O_CLOEXEC);
    struct statfs fs;
    if (proc < 0 || fstatfs(proc, &fs) || fs.f_type != PROC_SUPER_MAGIC) goto done;
    file = openat(deepest, ".", O_TMPFILE | O_WRONLY | O_CLOEXEC, 0600);
    if (file < 0 || fstat(file, &st) || (st.st_mode & 07777) != 0600) goto done;
    for (size_t pos = 0; pos < body_len;) {
        ssize_t wrote = write(file, body + pos, body_len - pos);
        if (wrote <= 0) goto done;
        pos += (size_t)wrote;
    }
    if (fsync(file) || !source_matches(root, root_len, source, size, identity, modified, check)) goto done;
    for (size_t i = existing; i < 3; i++) {
        if (mkdirat(deepest, parts[i], 0700)) goto done;
        dirs[i] = cache_child(deepest, parts[i], 1);
        if (dirs[i] < 0) goto done;
        deepest = dirs[i];
    }

    int observed = walk((const uint8_t *)path, strlen(path), 0);
    int same = same_dir(observed, parent);
    for (size_t i = 0; same && i < 3; i++) {
        int next = cache_child(observed, parts[i], 1);
        close(observed);
        observed = next;
        same = same_dir(observed, dirs[i]);
    }
    if (observed >= 0) close(observed);
    if (!same || !source_matches(root, root_len, source, size, identity, modified, check)) goto done;
    char fd[24];
    snprintf(fd, sizeof(fd), "%d", file);
    if (replace && unlinkat(deepest, "commands.bin", 0) && errno != ENOENT) goto done;
    ok = !linkat(proc, fd, deepest, "commands.bin", AT_SYMLINK_FOLLOW);
done:
    free(check);
    if (proc >= 0) close(proc);
    if (file >= 0) close(file);
    for (size_t i = 0; i < 3; i++) if (dirs[i] >= 0) close(dirs[i]);
    close(parent);
    return ok;
}
#endif

#ifdef LANDO_HANDLES
enum { GENERATION_KEY_LEN = 12 };

static int valid_generation_key(const uint8_t *key, size_t n) {
    if (!key || n != GENERATION_KEY_LEN) return 0;
    for (size_t i = 0; i < n; i++) {
        uint8_t c = key[i];
        if (!(c >= '0' && c <= '9') && !(c >= 'a' && c <= 'f')) return 0;
    }
    return 1;
}
#endif

// 0 = unproven or conflict, 1 = proven absent, 2 = exact current bytes.
uint64_t lando_generation_status(const uint8_t *cache, size_t len,
                                 const uint8_t *key, size_t n,
                                 const uint8_t *body, size_t size) {
#ifdef LANDO_HANDLES
    if (!lando_admit() || !valid_generation_key(key, n) || !body || !size || size > 1048576) return 0;
    char bucket[sizeof("tooling-") + GENERATION_KEY_LEN];
    snprintf(bucket, sizeof(bucket), "tooling-%.*s", (int)n, key);
    return cache_slot(cache, len, bucket, body, size, 0);
#else
    (void)cache; (void)len; (void)key; (void)n; (void)body; (void)size;
    return 0;
#endif
}

uint64_t lando_static_cache_create(const uint8_t *cache, size_t len,
                                  const uint8_t *key, size_t n,
                                  const uint8_t *name, size_t name_len,
                                  const uint8_t *root, size_t root_len,
                                  const uint8_t *source, size_t size,
                                  const uint8_t *identity, size_t identity_len,
                                  uint64_t modified, const uint8_t *body, size_t body_len) {
#ifdef LANDO_HANDLES
    if (!lando_admit() || !valid_generation_key(key, n) || !name || !name_len || name_len > 96 ||
        !source || !size || size > 1048576 || !identity || identity_len != 64 ||
        !body || !body_len || body_len > 1048576) return 0;
    for (size_t i = 0; i < name_len; i++) {
        uint8_t c = name[i];
        if (!(c >= 'a' && c <= 'z') && !(c >= 'A' && c <= 'Z') &&
            !(c >= '0' && c <= '9') && c != '-' && c != '_' && c != '.') return 0;
    }
    char named[96 + 1 + GENERATION_KEY_LEN + 1], tooling[sizeof("tooling-") + GENERATION_KEY_LEN];
    snprintf(named, sizeof(named), "%.*s-%.*s", (int)name_len, name, (int)n, key);
    snprintf(tooling, sizeof(tooling), "tooling-%.*s", (int)n, key);
    if (!strcmp(named, tooling)) return 0;

    // Preflight both slots before any mutation. Invalid or uncertain entries
    // are never repair targets. Publish the completion-authoritative slot last.
    if (cache_slot(cache, len, named, body, body_len, 1) == CONFLICT ||
        cache_slot(cache, len, tooling, body, body_len, 1) == CONFLICT) return 0;
    const char *slots[] = {named, tooling};
    for (size_t i = 0; i < 2; i++) {
        enum Slot current = cache_slot(cache, len, slots[i], body, body_len, 1);
        if (current == CONFLICT) return 0;
        if (i == 1 && cache_slot(cache, len, named, body, body_len, 1) != CURRENT) return 0;
        if (current == MISSING &&
            !create_slot(cache, len, slots[i], root, root_len, source, size, identity, modified, body, body_len) &&
            cache_slot(cache, len, slots[i], body, body_len, 1) != CURRENT) return 0;
    }
    uint8_t *check = malloc(size + 40);
    if (!check) return 0;
    int ok = cache_slot(cache, len, named, body, body_len, 1) == CURRENT &&
             cache_slot(cache, len, tooling, body, body_len, 1) == CURRENT &&
             source_matches(root, root_len, source, size, identity, modified, check);
    free(check);
    return ok;
#else
    (void)cache; (void)len; (void)key; (void)n; (void)name; (void)name_len; (void)root; (void)root_len;
    (void)source; (void)size; (void)identity; (void)identity_len; (void)modified; (void)body; (void)body_len;
    return 0;
#endif
}

#ifdef LANDO_HANDLES
// List only the pinned directory. Admit the next receipt component and,
// at the provider root, the separately checked empty locks directory.
static int start_state_directory(int pin, const char *next, int present, int locks) {
    int fd = openat(pin, ".", O_RDONLY | O_DIRECTORY | O_CLOEXEC | O_NOATIME);
    if (fd < 0) return 0;
    DIR *dir = fdopendir(fd);
    if (!dir) { close(fd); return 0; }
    int seen = 0, seen_locks = 0, ok = 0;
    for (;;) {
        errno = 0;
        struct dirent *entry = readdir(dir);
        if (!entry) { ok = !errno && seen == present && seen_locks == locks; break; }
        if (!strcmp(entry->d_name, ".") || !strcmp(entry->d_name, "..")) continue;
        if (present && !seen && !strcmp(entry->d_name, next)) seen = 1;
        else if (locks && !seen_locks && !strcmp(entry->d_name, "locks")) seen_locks = 1;
        else break;
    }
    return !closedir(dir) && ok;
}

static int start_state_equal(const struct stat *before, const struct stat *after) {
    return lando_equal(before, after) && before->st_mode == after->st_mode &&
           before->st_uid == after->st_uid && before->st_gid == after->st_gid &&
           before->st_nlink == after->st_nlink;
}

enum { START_STATE_LEVELS = 6, START_STATE_STAMP_FIELDS = 10 };

static void start_state_stamp(uint64_t *out, const struct stat *st) {
    const uint64_t fields[START_STATE_STAMP_FIELDS] = {st->st_dev, st->st_ino, st->st_size, st->st_uid,
        st->st_mode, st->st_nlink, st->st_ctim.tv_sec, st->st_ctim.tv_nsec,
        st->st_mtim.tv_sec, st->st_mtim.tv_nsec};
    memcpy(out, fields, sizeof(fields));
}
#endif

// One observation of the isolated Podman record chain. On failure no bytes
// are eligible for use. The stamp is process-local evidence, not a file
// format, resource identity, or permission to mutate.
uint64_t lando_start_state_v1(const uint8_t *path, size_t len, uint8_t *identity,
                              size_t identity_len, uint8_t *body, size_t capacity) {
#ifdef LANDO_HANDLES
    enum { LEVELS = START_STATE_LEVELS };
    uint64_t stamp[LEVELS+1][START_STATE_STAMP_FIELDS] = {{0}};
    if (!path || !identity || identity_len != sizeof(stamp) ||
        !body || !capacity || len < 3 || len > 4095 || path[0] != '/' ||
        path[len-1] == '/' || memchr(path, 0, len)) return 0;
    char relative[4096];
    memcpy(relative, path, len);
    relative[len] = 0;
    char *leaf = strrchr(relative, '/');
    if (leaf == relative || !strcmp(leaf+1, ".") || !strcmp(leaf+1, "..")) return 0;
    *leaf++ = 0;
    const char *names[LEVELS] = {NULL, leaf, "plugin-state", "@lando", "provider-podman", "applied-plans.json"};
    int pins[LEVELS] = {-1, -1, -1, -1, -1, -1};
    struct stat states[LEVELS], current, locks_state;
    uint64_t result = 0;
    int count = 0, fresh_parent = -1, locks = -1;
    pins[0] = walk((const uint8_t *)relative, strlen(relative), 0);
    if (pins[0] < 0 || fstat(pins[0], &states[0])) goto done;
    count = 1;
    for (int i = 1; i < LEVELS; i++) {
        pins[i] = lando_pin(pins[i-1], names[i]);
        if (pins[i] < 0 && errno != ENOENT) goto done;
        if (i == LEVELS-1 && pins[i] >= 0) {
            // The completed plugin operation lock leaves an empty locks
            // directory. A lock entry or uncertain observation refuses.
            locks = lando_pin(pins[i-1], "locks");
            if (locks < 0 && errno != ENOENT) goto done;
            if (locks >= 0 && (fstat(locks, &locks_state) || !S_ISDIR(locks_state.st_mode) ||
                locks_state.st_uid != geteuid() || (locks_state.st_mode & 07777) != 0700 ||
                !start_state_directory(locks, NULL, 0, 0))) goto done;
        }
        if (i > 1 && !start_state_directory(pins[i-1], names[i], pins[i] >= 0, locks >= 0)) goto done;
        if (pins[i] < 0) break;
        if (fstat(pins[i], &states[i]) || states[i].st_uid != geteuid()) goto done;
        mode_t mode = states[i].st_mode;
        if (i < LEVELS-1) {
            if (!S_ISDIR(mode) || ((mode & 07777) != 0700 && (mode & 07777) != 0755)) goto done;
        } else {
            if (!S_ISREG(mode) || (mode & 07777) != 0600 || states[i].st_nlink != 1 ||
                states[i].st_size <= 0 || (uint64_t)states[i].st_size > capacity ||
                !lando_read_pin(pins[i], body, (size_t)states[i].st_size, &states[i])) goto done;
        }
        count++;
    }
    fresh_parent = walk((const uint8_t *)relative, strlen(relative), 0);
    if (fresh_parent < 0 || fstat(fresh_parent, &current) ||
        !start_state_equal(&states[0], &current)) goto done;
    if (count < LEVELS &&
        (!fstatat(pins[count-1], names[count], &current, AT_SYMLINK_NOFOLLOW) || errno != ENOENT)) goto done;
    if (locks >= 0) {
        if (fstat(locks, &current) || !start_state_equal(&locks_state, &current) ||
            fstatat(pins[LEVELS-2], "locks", &current, AT_SYMLINK_NOFOLLOW) ||
            !start_state_equal(&locks_state, &current)) goto done;
        start_state_stamp(stamp[LEVELS], &locks_state);
    }
    for (int i = count-1; i >= 0; i--) {
        if (fstat(pins[i], &current) || !start_state_equal(&states[i], &current)) goto done;
        if (i > 0 && (fstatat(pins[i-1], names[i], &current, AT_SYMLINK_NOFOLLOW) ||
            !start_state_equal(&states[i], &current))) goto done;
        start_state_stamp(stamp[i], &states[i]);
    }
    memcpy(identity, stamp, sizeof(stamp));
    result = count == 1 ? 1 : count < LEVELS ? 2 : 2 + (uint64_t)states[LEVELS-1].st_size;
done:
    if (locks >= 0) close(locks);
    if (fresh_parent >= 0) close(fresh_parent);
    for (int i = 0; i < LEVELS; i++) if (pins[i] >= 0) close(pins[i]);
    return result;
#else
    (void)path; (void)len; (void)identity; (void)identity_len; (void)body; (void)capacity;
    return 0;
#endif
}

#include "installed_registry.h"
