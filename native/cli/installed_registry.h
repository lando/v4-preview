// Included by completion_lookup.c to share directory walking and inode pins.
#ifdef LANDO_HANDLES
#include <sys/file.h>
#include <pwd.h>

enum { PLUGIN_FILE = 16384, PLUGIN_STORE = 4194304 };
static const char plugin_registry[] = "registry-v2.json";
static const char plugin_stage[] = ".registry-v2.pending";

static int plugin_regular(int fd, struct stat *st, size_t limit, int system) {
    return !fstat(fd, st) && S_ISREG(st->st_mode) && st->st_nlink == 1 &&
        (st->st_uid == geteuid() || (system && !st->st_uid)) &&
        (system ? !(st->st_mode & 022) : plugin_write_private(st)) &&
        st->st_size >= 0 && (uint64_t)st->st_size <= limit;
}

static int plugin_matches(int dir, const char *path, const struct stat *before) {
    int fd = lando_pin(dir, path);
    if (fd < 0) return errno == ENOENT && !before->st_ino;
    struct stat now;
    int ok = !fstat(fd, &now) && lando_equal(before, &now) &&
        before->st_mode == now.st_mode && before->st_uid == now.st_uid && before->st_gid == now.st_gid;
    close(fd);
    return ok;
}

enum plugin_input { PACKAGE_FILE, SYSTEM_FILE, PROJECT_FILE };

// Sizes are biased by one: 0 = refusal, 1 = missing, larger than capacity
// asks the caller to retry with that much space.
static size_t plugin_read(int dir, const char *name, uint8_t *out, size_t cap,
                          size_t limit, enum plugin_input kind, struct stat *st) {
    int fd = lando_pin(dir, name);
    if (fd < 0) return errno == ENOENT ? 1 : 0;
    int ok = plugin_regular(fd, st, limit, kind == SYSTEM_FILE) && (st->st_size || kind == PROJECT_FILE);
    if (ok && (size_t)st->st_size <= cap) {
        if (st->st_uid == geteuid()) ok = lando_read_pin(fd, out, st->st_size, st);
        else {
            // O_NOATIME requires ownership. Reopen only the checked inode.
            char pin[64];
            snprintf(pin, sizeof(pin), "/proc/self/fd/%d", fd);
            int input = open(pin, O_RDONLY | O_CLOEXEC | O_NONBLOCK | O_NOCTTY);
            struct stat now;
            ok = input >= 0 && !fstat(input, &now) && lando_equal(st, &now) &&
                read(input, out, st->st_size) == st->st_size;
            if (input >= 0) close(input);
        }
    }
    close(fd);
    return ok && plugin_matches(dir, name, st) ? 1 + (size_t)st->st_size : 0;
}

static int plugin_path(char path[4096], const uint8_t *bytes, size_t n) {
    if (!lando_admit() || !bytes || n < 2 || n >= 4096 || bytes[0] != '/' ||
        memchr(bytes, 0, n)) return 0;
    memcpy(path, bytes, n);
    path[n] = 0;
    return 1;
}

static int plugin_stage_owned(int dir) {
    struct stat st;
    if (fstatat(dir, plugin_stage, &st, AT_SYMLINK_NOFOLLOW)) return errno == ENOENT;
    return S_ISREG(st.st_mode) && st.st_uid == geteuid() && st.st_nlink == 1 &&
           !(st.st_mode & 077) && !unlinkat(dir, plugin_stage, 0);
}

static int same_plugin_dir(int dir, const struct stat *before) {
    struct stat now;
    return !fstat(dir, &now) && now.st_dev == before->st_dev && now.st_ino == before->st_ino &&
        now.st_mode == before->st_mode && now.st_uid == before->st_uid && now.st_gid == before->st_gid;
}
#endif

uint64_t lando_plugin_account(uint8_t *out, size_t cap) {
#ifdef LANDO_HANDLES
    struct passwd account, *found;
    char buf[16384];
    if (!lando_admit() || getpwuid_r(geteuid(), &account, buf, sizeof(buf), &found) || !found)
        return 0;
    size_t name = strlen(account.pw_name), home = strlen(account.pw_dir);
    if (!name || !home || name + home > cap) return 0;
    memcpy(out, account.pw_name, name);
    memcpy(out + name, account.pw_dir, home);
    return ((uint64_t)name << 32) | (name + home);
#else
    return 0;
#endif
}

uint64_t lando_plugin_project(const uint8_t *root, size_t len, const uint8_t *relative,
                              size_t size, uint8_t *out, size_t cap) {
#ifdef LANDO_HANDLES
    char path[4096], name[513];
    if (!plugin_path(path, root, len) || !size || size >= sizeof(name) ||
        !relative || memchr(relative, 0, size) || cap > 1048576) return 0;
    memcpy(name, relative, size);
    name[size] = 0;
    int fd = lando_pin(AT_FDCWD, path);
    if (fd < 0) return 0;
    struct stat base, file = {0};
    size_t n = 0;
    if (source_dir(fd, &base))
        // Zero capacity probes the pinned target without reading its contents.
        n = plugin_read(fd, name, out, cap, cap ? cap : 32768, PROJECT_FILE, &file);
    if (n && !plugin_matches(fd, name, &file)) n = 0;
    close(fd);
    // Distinguish absence (1) from a present but empty file (2).
    return n && plugin_matches(AT_FDCWD, path, &base) ? n + !!file.st_ino : 0;
#else
    return 0;
#endif
}

uint64_t lando_plugin_read(const uint8_t *root, size_t len, uint64_t kind,
                           uint8_t *out, size_t cap) {
#ifdef LANDO_HANDLES
    char path[4096];
    if (!plugin_path(path, root, len)) return 0;
    int test = lando_pin(AT_FDCWD, path);
    if (test < 0) return errno == ENOENT ? 1 : 0;
    close(test);
    int system = kind == 1;
    int fd = walk_directories(root, len, 0, system ? PLUGIN_SYSTEM : PLUGIN_READ);
    if (fd < 0) return 0;
    struct stat st;
    const char *name = kind == 2 ? "config.yml" : plugin_registry;
    size_t result = plugin_read(fd, name, out, cap, PLUGIN_STORE, system ? SYSTEM_FILE : PACKAGE_FILE, &st);
    close(fd);
    return result;
#else
    return 0;
#endif
}

// No archive member is ever opened on disk. A directory returns the two
// fixed-name files in one observation, with the manifest length in the high word.
// UINT32_MAX marks diagnostic-only package.json (zero bytes if absent).
uint64_t lando_plugin_capture(const uint8_t *source, size_t len, uint64_t directory_only,
                              uint8_t *out, size_t cap) {
#ifdef LANDO_HANDLES
    char path[4096];
    if (cap < 2 * PLUGIN_FILE || !plugin_path(path, source, len)) return 0;
    int fd = lando_pin(AT_FDCWD, path);
    if (fd < 0) return 0;
    struct stat root, manifest = {0}, entry = {0};
    uint64_t result = 0;
    if (fstat(fd, &root)) goto done;
    if (!S_ISDIR(root.st_mode)) {
        if (directory_only || !plugin_regular(fd, &root, PLUGIN_STORE, 0)) goto done;
        if ((size_t)root.st_size > cap || lando_read_pin(fd, out, root.st_size, &root))
            result = root.st_size;
    } else {
        if (root.st_uid != geteuid() || !plugin_write_private(&root)) goto done;
        size_t m = plugin_read(fd, "plugin.json", out, cap, PLUGIN_FILE, PACKAGE_FILE, &manifest);
        if (m == 1) {
            struct stat metadata = {0};
            size_t n = plugin_read(fd, "package.json", out, cap, PLUGIN_FILE, PACKAGE_FILE, &metadata);
            if (!n || !plugin_matches(fd, "plugin.json", &manifest) ||
                !plugin_matches(fd, "package.json", &metadata)) goto done;
            result = ((uint64_t)UINT32_MAX << 32) | (n - 1);
        } else {
            if (!m) goto done;
            size_t n = plugin_read(fd, "index.js", out + m - 1, cap - m + 1, PLUGIN_FILE, PACKAGE_FILE, &entry);
            if (!n || !plugin_matches(fd, "plugin.json", &manifest) ||
                !plugin_matches(fd, "index.js", &entry)) goto done;
            result = ((uint64_t)(m - 1) << 32) | (m + n - 2);
        }
    }
    if (!plugin_matches(AT_FDCWD, path, &root)) result = 0;
done:
    close(fd);
    return result;
#else
    return 0;
#endif
}

// Serialize writers on the directory inode. Byte comparison under the lock
// keeps a stale reader from overwriting a concurrent install or revocation.
uint64_t lando_plugin_replace(const uint8_t *root, size_t len, const uint8_t *before,
                              size_t old, const uint8_t *after, size_t size) {
#ifdef LANDO_HANDLES
    if (old > PLUGIN_STORE || size > PLUGIN_STORE) return 0;
    int anchor = walk_directories(root, len, 0, PLUGIN_WRITE);
    if (anchor < 0) return 0;
    int dir = openat(anchor, ".", O_DIRECTORY | O_RDONLY | O_CLOEXEC);
    close(anchor);
    if (dir < 0) return 0;
    int result = 0, pending = -1;
    uint8_t *bytes = malloc(old + 1);
    struct stat directory, original = {0}, staged;
    if (!bytes || flock(dir, LOCK_EX) || fstat(dir, &directory) || directory.st_uid != geteuid() ||
        !plugin_write_private(&directory) || !same_plugin_dir(dir, &directory) || !plugin_stage_owned(dir)) goto done;
    size_t n = plugin_read(dir, plugin_registry, bytes, old, PLUGIN_STORE, PACKAGE_FILE, &original);
    if (!n) goto done;
    if (n != old + 1 || (old && memcmp(bytes, before, old))) { result = 2; goto done; }
    if (size) {
        pending = openat(dir, plugin_stage, O_WRONLY | O_CREAT | O_EXCL | O_CLOEXEC | O_NOFOLLOW, 0600);
        if (pending < 0 || write(pending, after, size) != (ssize_t)size ||
            fsync(pending) || fstat(pending, &staged) || !plugin_matches(dir, plugin_stage, &staged)) goto done;
    }
    if (!plugin_matches(dir, plugin_registry, &original) || !same_plugin_dir(dir, &directory)) goto done;
    if (size ? renameat(dir, plugin_stage, dir, plugin_registry) :
        (old && unlinkat(dir, plugin_registry, 0))) goto done;
    result = !fsync(dir);
done:
    if (pending >= 0) {
        close(pending);
        if (!result) plugin_stage_owned(dir);
    }
    free(bytes);
    close(dir);
    return result;
#else
    return 0;
#endif
}
