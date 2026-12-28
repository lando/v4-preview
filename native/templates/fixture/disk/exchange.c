// Linux-only fixture. No path from the caller, no exported project writer.
#define _GNU_SOURCE
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <linux/magic.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <sys/statfs.h>
#include <sys/statvfs.h>
#include <unistd.h>

enum { DIR_FLAGS = O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC };
enum { SUCCESS, LEAF_LINK, DIRECTORY_LINK, OCCUPIED, UNDO, SUBSTITUTION, MISSING_SOURCE };
typedef struct { const uint8_t *bytes; size_t length; } Text;
typedef struct { Text root; const char *name; Text fragment; } Tree;
static const char root[] = ".lando.yml";
static const char parts[] = ".lando";

// Abort the whole probe on an unexpected result. Its private mount then dies
// with PID 1. Never recursively traverse unknown entries to attempt cleanup.
#define CHECK(expr) do { if (!(expr)) return __LINE__; } while (0)

static bool empty_tmp(void) {
    DIR *dir = opendir("/tmp");
    if (!dir) return false;
    errno = 0;
    struct dirent *item;
    while ((item = readdir(dir)))
        if (strcmp(item->d_name, ".") && strcmp(item->d_name, "..")) break;
    bool empty = !item && !errno;
    return closedir(dir) == 0 && empty;
}

static bool isolated(void) {
    struct statfs tmp;
    struct statvfs fs;
    struct stat parent, child;
    if (getpid() != 1 || statvfs("/", &fs) || !(fs.f_flag & ST_RDONLY) ||
        statfs("/tmp", &tmp) || tmp.f_type != TMPFS_MAGIC ||
        stat("/", &parent) || lstat("/tmp", &child) || !S_ISDIR(child.st_mode) ||
        parent.st_dev == child.st_dev || !empty_tmp()) return false;
    FILE *net = fopen("/proc/net/dev", "r");
    if (!net) return false;
    char line[512], device[32];
    bool only_loopback = true;
    unsigned count = 0;
    while (fgets(line, sizeof line, net)) {
        if (!strchr(line, ':')) continue;
        if (sscanf(line, " %31[^:]", device) != 1 || strcmp(device, "lo")) only_loopback = false;
        count++;
    }
    bool ok = !ferror(net) && only_loopback && count == 1;
    return fclose(net) == 0 && ok;
}

static bool anchored(int parent, const char *name, int fd) {
    struct stat a, b;
    return !fstat(fd, &a) && !fstatat(parent, name, &b, AT_SYMLINK_NOFOLLOW) &&
           S_ISDIR(b.st_mode) && a.st_dev == b.st_dev && a.st_ino == b.st_ino &&
           b.st_uid == geteuid() && (b.st_mode & 07777) == 0700;
}

static bool create_file(int dir, const char *name, Text text, mode_t mode) {
    int fd = openat(dir, name, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW | O_CLOEXEC, mode);
    if (fd < 0) return false;
    bool ok = write(fd, text.bytes, text.length) == (ssize_t)text.length && fsync(fd) == 0;
    return close(fd) == 0 && ok;
}

static bool matches(int dir, const char *name, Text text, mode_t mode) {
    uint8_t buffer[1024];
    struct stat info;
    int fd = openat(dir, name, O_RDONLY | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC);
    if (fd < 0) return false;
    bool ok = fstat(fd, &info) == 0 && S_ISREG(info.st_mode) && info.st_nlink == 1 &&
              info.st_uid == geteuid() && (info.st_mode & 07777) == mode &&
              info.st_size == (off_t)text.length && text.length <= sizeof buffer &&
              read(fd, buffer, sizeof buffer) == (ssize_t)text.length &&
              memcmp(buffer, text.bytes, text.length) == 0;
    return close(fd) == 0 && ok;
}

static bool populate(int dir, Tree tree) {
    if (tree.fragment.length) {
        if (mkdirat(dir, parts, 0700)) return false;
        int sub = openat(dir, parts, DIR_FLAGS);
        if (sub < 0) return false;
        bool ok = create_file(sub, tree.name, tree.fragment, 0644) && fsync(sub) == 0;
        if (close(sub) || !ok) return false;
    }
    return (!tree.root.length || create_file(dir, root, tree.root, 0600)) && fsync(dir) == 0;
}

static bool verify(int dir, Tree tree) {
    if (tree.root.length) {
        if (!matches(dir, root, tree.root, 0600)) return false;
    } else {
        struct stat info;
        if (fstatat(dir, root, &info, AT_SYMLINK_NOFOLLOW) == 0 || errno != ENOENT) return false;
    }
    int sub = openat(dir, parts, DIR_FLAGS);
    if (sub < 0) return errno == ENOENT && !tree.fragment.length;
    bool ok = tree.fragment.length && matches(sub, tree.name, tree.fragment, 0644);
    return close(sub) == 0 && ok;
}

static bool discard(int dir, Tree tree) {
    if (tree.fragment.length) {
        int sub = openat(dir, parts, DIR_FLAGS);
        if (sub < 0 || unlinkat(sub, tree.name, 0) || close(sub) ||
            unlinkat(dir, parts, AT_REMOVEDIR)) return false;
    }
    return (!tree.root.length || unlinkat(dir, root, 0) == 0) && close(dir) == 0;
}

// On success this closes only the discarded tree and leaves the visible
// directory descriptor open for independent readback by fixture_exchange.
static int exercise_stage(int dir, int old, int next, unsigned present, unsigned fault,
                          Tree before, Tree staged, Tree after) {
    if (fault == LEAF_LINK) {
        CHECK(!symlinkat("../shop/.lando.yml", next, root));
        CHECK(!create_file(next, root, after.root, 0600) && errno == EEXIST);
        CHECK(!unlinkat(next, root, 0) && !close(next));
        return 0;
    }
    if (fault == DIRECTORY_LINK) {
        CHECK(!symlinkat("../shop", next, parts));
        CHECK(openat(next, parts, DIR_FLAGS) < 0 && (errno == ENOTDIR || errno == ELOOP));
        CHECK(!unlinkat(next, parts, 0) && !close(next));
        return 0;
    }

    CHECK(populate(next, staged) && verify(next, staged));
    CHECK(anchored(dir, "shop", old) && verify(old, before));
    // Two changes exchange whole directories. A single change exchanges
    // the root file or inserts only the missing .lando tree.
    int from = present ? next : dir;
    int to = present ? old : dir;
    const char *leaf = present == 1 ? root : parts;
    const char *src = present ? leaf : "stage";
    const char *dst = present ? leaf : "shop";
    unsigned flags = present == 2 ? RENAME_NOREPLACE : RENAME_EXCHANGE;
    CHECK(anchored(dir, "stage", next));
    if (fault == SUBSTITUTION) {
        CHECK(!renameat2(dir, "stage", dir, "held", RENAME_NOREPLACE));
        CHECK(!mkdirat(dir, "stage", 0700) && !anchored(dir, "stage", next));
        CHECK(!unlinkat(dir, "stage", AT_REMOVEDIR));
        CHECK(!renameat2(dir, "held", dir, "stage", RENAME_NOREPLACE));
    } else if (fault == MISSING_SOURCE) {
        // Exercise the same syscall and flags as the successful publication.
        CHECK(!renameat2(from, src, dir, "held", RENAME_NOREPLACE));
        CHECK(renameat2(from, src, to, dst, flags) < 0 && errno == ENOENT);
        CHECK(!renameat2(dir, "held", from, src, RENAME_NOREPLACE));
    } else if (fault == OCCUPIED) {
        if (present == 2) CHECK(!mkdirat(old, parts, 0700));
        CHECK(renameat2(from, src, to, dst, RENAME_NOREPLACE) < 0 && errno == EEXIST);
        if (present == 2) CHECK(!unlinkat(old, parts, AT_REMOVEDIR));
    } else {
        CHECK(!renameat2(from, src, to, dst, flags));
        CHECK(anchored(dir, "shop", present ? old : next));
        CHECK(verify(present ? old : next, after));
        if (fault == UNDO) {
            CHECK(!renameat2(to, dst, from, src, flags));
        } else if (!present) {
            next = old;
            staged = before;
        } else if (present == 1) {
            staged.root = before.root;
        } else {
            staged.fragment.length = 0;
        }
    }
    CHECK(anchored(dir, "stage", next) && verify(next, staged));
    CHECK(discard(next, staged));
    return 0;
}

uint64_t fixture_exchange(uint64_t id, uint64_t present, uint64_t fault,
                          const uint8_t *original, size_t n, const uint8_t *linked, size_t m,
                          const uint8_t *fragment, size_t k) {
    CHECK(isolated());
    CHECK(id < 2 && present < 4 && fault <= MISSING_SOURCE && (present != 3 || fault == SUCCESS));
    CHECK(n && m > n && m <= 1024 && k && k <= 1024 && !memcmp(original, linked, n));
    Tree after = {{linked, m}, id ? "mailpit.yml" : "redis.yml", {fragment, k}};
    Tree before = after;
    if (!(present & 1)) before.fragment.length = 0;
    if (!(present & 2)) before.root = (Text){original, n};

    char scratch[] = "/tmp/fixture-XXXXXX";
    umask(0022);
    CHECK(mkdtemp(scratch));
    int dir = open(scratch, DIR_FLAGS);
    CHECK(dir >= 0 && anchored(AT_FDCWD, scratch, dir));
    CHECK(!mkdirat(dir, "shop", 0700));
    int old = openat(dir, "shop", DIR_FLAGS);
    CHECK(old >= 0 && populate(old, before) && verify(old, before));
    CHECK(anchored(dir, "shop", old));
    // Record leaf identity independently of content and receipt metadata.
    struct stat initial_root, initial_fragment, current;
    CHECK(!fstatat(old, root, &initial_root, AT_SYMLINK_NOFOLLOW));
    if (present & 1) {
        int sub = openat(old, parts, DIR_FLAGS);
        CHECK(sub >= 0 && !fstatat(sub, before.name, &initial_fragment, AT_SYMLINK_NOFOLLOW));
        CHECK(!close(sub));
    }
    bool committed = present != 3 && fault == SUCCESS;
    if (present != 3) {
        CHECK(!mkdirat(dir, "stage", 0700));
        int next = openat(dir, "stage", DIR_FLAGS);
        CHECK(next >= 0 && anchored(dir, "stage", next));
        Tree staged = after;
        if (present & 1) staged.fragment.length = 0;
        if (present & 2) staged.root.length = 0;
        int failure = exercise_stage(dir, old, next, present, fault, before, staged, after);
        if (failure) return failure;
        if (committed && !present) old = next;
        CHECK(!unlinkat(dir, "stage", AT_REMOVEDIR));
    }
    Tree visible = committed ? after : before;
    CHECK(anchored(dir, "shop", old) && verify(old, visible));
    CHECK(!fstatat(old, root, &current, AT_SYMLINK_NOFOLLOW));
    CHECK((initial_root.st_ino != current.st_ino) == (committed && !(present & 2)));
    if (present & 1) {
        int sub = openat(old, parts, DIR_FLAGS);
        CHECK(sub >= 0 && !fstatat(sub, before.name, &current, AT_SYMLINK_NOFOLLOW));
        CHECK(current.st_ino == initial_fragment.st_ino && !close(sub));
    }
    CHECK(discard(old, visible) && !unlinkat(dir, "shop", AT_REMOVEDIR));
    CHECK(!close(dir) && !rmdir(scratch) && empty_tmp());
    return 0;
}
