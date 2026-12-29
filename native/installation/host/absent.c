#define _GNU_SOURCE
#include "absent.h"
#include <stdlib.h>

#if defined(__linux__) && !defined(LANDO_NO_HANDLES) && defined(__has_include)
#if __has_include(<linux/openat2.h>)
#include <errno.h>
#include <fcntl.h>
#include <linux/openat2.h>
#include <string.h>
#include <sys/stat.h>
#include <sys/syscall.h>
#include <unistd.h>
#ifdef SYS_openat2
#define LANDO_ABSENCE_AVAILABLE

struct AbsentScan {
    const InstallationAnchor *anchors;
    struct stat first[4];
};

static int matches(const InstallationAnchor *a, RootClaim claim) {
    if (!a->parent || !a->leaf || !claim.data || a->fd < 0) return 0;
    size_t n = strnlen(a->parent, 1025), m = strnlen(a->leaf, 97);
    if (n < 2 || n > 1024 || !m || m > 96 || n + 1 + m > 1024 ||
        claim.length != n + 1 + m || a->parent[0] != '/' || a->parent[n-1] == '/' ||
        strchr(a->leaf, '/') || !strcmp(a->leaf, ".") || !strcmp(a->leaf, "..")) return 0;
    if (strstr(a->parent, "//") || strstr(a->parent, "/./") || strstr(a->parent, "/../") ||
        !strcmp(strrchr(a->parent, '/'), "/.") || !strcmp(strrchr(a->parent, '/'), "/..")) return 0;
    return !memcmp(claim.data, a->parent, n) && claim.data[n] == '/' &&
           !memcmp(claim.data + n + 1, a->leaf, m);
}

static int same(const struct stat *a, const struct stat *b) {
    return a->st_dev == b->st_dev && a->st_ino == b->st_ino &&
           a->st_ctim.tv_sec == b->st_ctim.tv_sec && a->st_ctim.tv_nsec == b->st_ctim.tv_nsec &&
           a->st_mtim.tv_sec == b->st_mtim.tv_sec && a->st_mtim.tv_nsec == b->st_mtim.tv_nsec;
}

// Only the host-approved parent is opened, for metadata. A successful
// no-follow stat of any leaf (including a dangling symlink) refuses.
static int absent(const InstallationAnchor *a, struct stat *parent) {
    if (fstat(a->fd, parent) || !S_ISDIR(parent->st_mode) || parent->st_uid != geteuid() ||
        (parent->st_mode & 022) || parent->st_dev != a->device || parent->st_ino != a->inode)
        return 0;
    struct open_how how = { .flags = O_PATH | O_DIRECTORY | O_CLOEXEC,
                            .resolve = RESOLVE_NO_SYMLINKS };
    int named = syscall(SYS_openat2, AT_FDCWD, a->parent, &how, sizeof(how));
    if (named < 0) return 0;
    struct stat check;
    int ok = !fstat(named, &check) && same(parent, &check) &&
             fstatat(a->fd, a->leaf, &check, AT_SYMLINK_NOFOLLOW) == -1 && errno == ENOENT &&
             !fstat(a->fd, &check) && same(parent, &check);
    close(named);
    return ok;
}

AbsentScan *installation_begin(const InstallationAnchor anchors[4], const RootClaim claims[4]) {
    if (!anchors || !claims) return NULL;
    for (unsigned i = 0; i < 4; i++) {
        if (!matches(&anchors[i], claims[i])) return NULL;
        for (unsigned j = 0; j < i; j++)
            if (anchors[i].device == anchors[j].device && anchors[i].inode == anchors[j].inode &&
                !strcmp(anchors[i].leaf, anchors[j].leaf)) return NULL;
    }
    AbsentScan *scan = calloc(1, sizeof(*scan));
    if (!scan) return NULL;
    scan->anchors = anchors;
    for (unsigned i = 0; i < 4; i++) {
        if (!absent(&anchors[i], &scan->first[i])) {
            free(scan);
            return NULL;
        }
    }
    return scan;
}

int installation_finish(AbsentScan *scan) {
    if (!scan) return 0;
    struct stat final;
    int ok = 1;
    for (unsigned i = 0; i < 4; i++) {
        if (!absent(&scan->anchors[i], &final) || !same(&scan->first[i], &final)) {
            ok = 0;
            break;
        }
    }
    free(scan);
    return ok;
}
#endif
#endif
#endif

#ifndef LANDO_ABSENCE_AVAILABLE
AbsentScan *installation_begin(const InstallationAnchor anchors[4], const RootClaim claims[4]) {
    (void)anchors;
    (void)claims;
    return NULL;
}
int installation_finish(AbsentScan *scan) { (void)scan; return 0; }
#endif
