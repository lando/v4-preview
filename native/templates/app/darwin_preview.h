// Darwin-only filesystem admission for an owned, read-only creation preview.
// The caller validates the plan, the physical path policy and the single leaf.
#ifndef LANDO_DARWIN_PREVIEW_H
#define LANDO_DARWIN_PREVIEW_H
#if defined(__APPLE__) && defined(__MACH__)
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <stdbool.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>

enum { PREVIEW_DIRECTORY = O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC };

static bool preview_stat(int fd, struct stat *st) {
    filesec_t security = filesec_init();
    if (!security) return false;
    int acl_present = 1;
    bool ok = !fstatx_np(fd, st, security) &&
        !filesec_query_property(security, FILESEC_ACL, &acl_present) &&
        !acl_present && S_ISDIR(st->st_mode);
    filesec_free(security);
    return ok;
}

static bool preview_same(const struct stat *a, const struct stat *b) {
    return a->st_dev == b->st_dev && a->st_ino == b->st_ino &&
        a->st_uid == b->st_uid && a->st_mode == b->st_mode &&
        a->st_ctimespec.tv_sec == b->st_ctimespec.tv_sec &&
        a->st_ctimespec.tv_nsec == b->st_ctimespec.tv_nsec &&
        a->st_mtimespec.tv_sec == b->st_mtimespec.tv_sec &&
        a->st_mtimespec.tv_nsec == b->st_mtimespec.tv_nsec;
}

static bool preview_owned_path(const char *cwd, uid_t user, const struct stat *expected) {
    int dir = open("/", PREVIEW_DIRECTORY);
    if (dir < 0) return false;
    struct stat st;
    bool ok = preview_stat(dir, &st) && st.st_uid == 0 && !(st.st_mode & 0022);
    for (const char *part = cwd + 1; ok && *part;) {
        size_t length = strcspn(part, "/");
        if (!length || length > NAME_MAX ||
            (length == 1 && part[0] == '.') ||
            (length == 2 && part[0] == '.' && part[1] == '.')) {
            ok = false;
            break;
        }
        char name[NAME_MAX + 1];
        memcpy(name, part, length);
        name[length] = '\0';
        int next = openat(dir, name, PREVIEW_DIRECTORY);
        close(dir);
        if (next < 0) return false;
        dir = next;
        ok = preview_stat(dir, &st) && (st.st_uid == 0 || st.st_uid == user) &&
            (!(st.st_mode & 0022) || (st.st_uid == 0 && (st.st_mode & S_ISVTX)));
        part += length;
        if (*part) part++;
    }
    ok = ok && preview_same(&st, expected);
    return close(dir) == 0 && ok;
}

static unsigned char preview_fold_ascii(unsigned char ch) {
    return ch >= 'A' && ch <= 'Z' ? ch + ('a' - 'A') : ch;
}

static bool preview_case_alias(const char *left, const char *right) {
    while (*left && *right) {
        if (preview_fold_ascii(*left++) != preview_fold_ascii(*right++)) return false;
    }
    return *left == *right;
}

static bool preview_absent(int parent, const char *name) {
    struct stat entry;
    if (!fstatat(parent, name, &entry, AT_SYMLINK_NOFOLLOW) || errno != ENOENT)
        return false;
    int fd = openat(parent, ".", PREVIEW_DIRECTORY);
    if (fd < 0) return false;
    DIR *entries = fdopendir(fd);
    if (!entries) {
        close(fd);
        return false;
    }
    // Refuse ASCII case aliases even on a case-sensitive volume. The lookup
    // above also catches the host filesystem's own aliases.
    bool absent = false;
    for (size_t i = 0; i < 16384; i++) {
        errno = 0;
        struct dirent *item = readdir(entries);
        if (!item) {
            absent = errno == 0;
            break;
        }
        if (preview_case_alias(item->d_name, name)) break;
    }
    return closedir(entries) == 0 && absent;
}

static bool darwin_owned_preview(const char *cwd, const char *name) {
    uid_t user = geteuid();
    char physical[PATH_MAX];
    if (!user || getuid() != user || getgid() != getegid() || cwd[0] != '/' || !cwd[1] ||
        !name[0] || strchr(name, '/') || !strcmp(name, ".") || !strcmp(name, "..") ||
        !getcwd(physical, sizeof physical) || strcmp(physical, cwd)) return false;
    int parent = open(".", PREVIEW_DIRECTORY);
    if (parent < 0) return false;
    struct stat before, after;
    bool ok = preview_stat(parent, &before) && before.st_uid == user &&
        (before.st_mode & 0700) == 0700 && !(before.st_mode & 07022) &&
        preview_owned_path(cwd, user, &before) && preview_absent(parent, name) &&
        preview_stat(parent, &after) && preview_same(&before, &after) &&
        preview_owned_path(cwd, user, &after) &&
        getcwd(physical, sizeof physical) && !strcmp(physical, cwd);
    return close(parent) == 0 && ok;
}
#endif
#endif
