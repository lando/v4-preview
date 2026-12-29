// One bounded observation below an OS-opened, user-owned private working directory.
// No file contents, caller-supplied descriptors or names returned to the CLI.
#define _GNU_SOURCE
#include <stdint.h>
#include <stddef.h>
#if defined(__linux__) && defined(__has_include)
#if __has_include(<linux/openat2.h>) && __has_include(<linux/capability.h>)
#include <errno.h>
#include <fcntl.h>
#include <linux/capability.h>
#include <linux/magic.h>
#include <sys/vfs.h>
#include <linux/openat2.h>
#include <string.h>
#include <sys/auxv.h>
#include <sys/stat.h>
#include <sys/syscall.h>
#include <unistd.h>
#if defined(SYS_openat2) && defined(SYS_capget)
#define RAW_LINUX

static int ordinary(void) {
    struct __user_cap_header_struct header = { .version = _LINUX_CAPABILITY_VERSION_3 };
    struct __user_cap_data_struct caps[2] = {0};
    errno = 0;
    if (getauxval(AT_SECURE) || errno || !getuid() || getuid() != geteuid() ||
        !getgid() || getgid() != getegid() || syscall(SYS_capget, &header, caps)) return 0;
    return !(caps[0].permitted | caps[1].permitted);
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

// Only direct components. A present file, dangling link or uncertain lookup
// is never evidence of absence. No retry using a weaker traversal primitive.
static int missing(int dir, char *relative) {
    struct stat before, entry;
    if (!owned(dir, &before)) return 0;
    char *next = strchr(relative, '/');
    if (next) *next++ = 0;
    if (!*relative || !strcmp(relative, ".") || !strcmp(relative, "..")) return 0;
    if (fstatat(dir, relative, &entry, AT_SYMLINK_NOFOLLOW))
        return errno == ENOENT && unchanged(dir, &before);
    if (!next || !S_ISDIR(entry.st_mode)) return 0;
    struct open_how how = { .flags = O_PATH | O_DIRECTORY | O_CLOEXEC,
        .resolve = RESOLVE_BENEATH | RESOLVE_NO_SYMLINKS | RESOLVE_NO_XDEV };
    int child = syscall(SYS_openat2, dir, relative, &how, sizeof(how));
    if (child < 0) return 0;
    int ok = unchanged(child, &entry) && missing(child, next) && unchanged(dir, &before);
    return !close(child) && ok;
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
#endif
#endif
#endif

uint64_t lando_raw_missing_v1(const uint8_t *root, size_t len) {
#ifdef RAW_LINUX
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
    int ok = !fstatfs(dir, &fs) &&
             (fs.f_type == TMPFS_MAGIC || fs.f_type == EXT4_SUPER_MAGIC ||
              fs.f_type == XFS_SUPER_MAGIC || fs.f_type == BTRFS_SUPER_MAGIC) &&
             owned(dir, &base) && !(base.st_mode & 0077) && reachable(cwd, &base) &&
             missing(dir, relative) && reachable(cwd, &base) &&
             getcwd(end, sizeof(end)) && !strcmp(cwd, end);
    return !close(dir) && ok;
#else
    (void)root;
    (void)len;
    return 0;
#endif
}
