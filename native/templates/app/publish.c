// Publication and preview for small, non-secret, text-only starter plans.
// Blood owns template selection and rendering. All borrowed slices expire on return.
#if defined(__linux__)
#define _GNU_SOURCE
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <stdio.h>
#include <sys/file.h>
#include <sys/random.h>
#include <sys/stat.h>
#elif defined(__APPLE__)
#include "darwin_preview.h"
#endif

#if defined(__linux__) || defined(__APPLE__)
#include <limits.h>
#include <stdbool.h>
#include <stdint.h>
#include <string.h>
#include <strings.h>
#include <unistd.h>

enum { OK, TARGET, PLAN, IO, PUBLISHED_UNSYNCED, EXISTS_YAML, EXISTS_TS };
enum { MAX_FILES = 16, DIR_FLAGS = O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC };

static bool safe_ascii(const char *s, size_t n, bool allow_del) {
    for (size_t i = 0; i < n; i++)
        if (s[i] < ' ' || (unsigned char)s[i] > (allow_del ? 127 : 126) || s[i] == '\\') return false;
    return true;
}

static bool component(const char *s, size_t n, const char *name) {
    return strlen(name) == n && !strncasecmp(s, name, n);
}

static bool permitted_path(const char *path, bool forbid_lando) {
    if (path[0] != '/' || !safe_ascii(path, strlen(path), false)) return false;
    bool lando = false;
    const char *p = path + 1;
    while (*p) {
        size_t n = strcspn(p, "/");
        if (component(p, n, ".git") || (lando && component(p, n, "scripts")) ||
            (forbid_lando && component(p, n, ".lando"))) return false;
        lando = component(p, n, ".lando");
        p += n;
        if (*p) p++;
    }
    return true;
}

uint64_t lando_template_cwd_v1(uint8_t *out, size_t capacity) {
    char *cwd = (char *)out;
    if (!capacity || !getcwd(cwd, capacity) || !permitted_path(cwd, false)) return 0;
    return strlen(cwd);
}

// Ordinary names exclude hidden files. The plan parser handles the Landofile separately.
static bool leaf(const char *s, size_t n, bool destination) {
    if (!n || n > NAME_MAX || !safe_ascii(s, n, destination) || s[0] == '.' || s[n-1] == '.' ||
        s[n-1] == ' ' || memchr(s, '/', n) || memchr(s, ':', n)) return false;
    const char *dot = memchr(s, '.', n);
    size_t base = dot ? (size_t)(dot - s) : n;
    if (component(s, base, "con") || component(s, base, "prn") ||
        component(s, base, "aux") || component(s, base, "nul")) return false;
    return !(base == 4 && s[3] >= '0' && s[3] <= '9' &&
             (component(s, 3, "com") || component(s, 3, "lpt")));
}

struct file {
    char dir[NAME_MAX + 1];
    const char *name;
    const uint8_t *data;
    size_t len;
    int fd;
    bool created;
};

// Consume path NUL content NUL pairs. Check the entire plan before creating anything.
static size_t parse(const uint8_t *p, size_t len, struct file *files, bool allow_lando) {
    size_t count = 0;
    while (len) {
        const uint8_t *sep = memchr(p, 0, len);
        if (count == MAX_FILES || !sep) return 0;
        struct file *f = &files[count];
        const char *path = (const char *)p;
        const char *slash = strchr(path, '/');
        if (slash) {
            size_t n = (size_t)(slash - path);
            if (!leaf(path, n, false)) return 0;
            memcpy(f->dir, path, n);
        }
        f->name = slash ? slash + 1 : path;
        bool landofile = allow_lando && !strcmp(path, ".lando.yml");
        if (!landofile && !leaf(f->name, strlen(f->name), false)) return 0;
        for (size_t j = 0; j < count; j++) {
            struct file *prev = &files[j];
            if ((!strcmp(prev->dir, f->dir) && !strcmp(prev->name, f->name)) ||
                (!*prev->dir && !strcmp(prev->name, f->dir)) ||
                (!*f->dir && !strcmp(f->name, prev->dir))) return 0;
        }
        f->data = sep + 1;
        len -= (size_t)(f->data - p);
        const uint8_t *end = memchr(f->data, 0, len);
        if (!end) return 0;
        f->len = (size_t)(end - f->data);
        len -= f->len + 1;
        p = end + 1;
        count++;
    }
    return count;
}

#endif

#if defined(__linux__)
static bool write_data(int fd, const uint8_t *data, size_t length) {
    size_t offset = 0;
    while (offset < length) {
        ssize_t n = write(fd, data + offset, length - offset);
        if (n < 0 && errno == EINTR) continue;
        if (n <= 0) return false;
        offset += (size_t)n;
    }
    return !fchmod(fd, 0644) && !fsync(fd);
}

static bool write_file(struct file *f) {
    int fd = openat(f->fd, f->name, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW | O_CLOEXEC, 0600);
    if (fd < 0) return false;
    f->created = true;
    bool ok = write_data(fd, f->data, f->len);
    return !close(fd) && ok;
}

static bool same_directory(int parent, const char *name, int fd) {
    struct stat path, opened;
    return !fstatat(parent, name, &path, AT_SYMLINK_NOFOLLOW) && !fstat(fd, &opened) &&
           path.st_dev == opened.st_dev && path.st_ino == opened.st_ino;
}

// Resolve the physical path with descriptors. Root-owned sticky ancestors
// such as /tmp are allowed, but the destination parent must belong to us.
static bool owned_path(const char *cwd, int target) {
    struct stat st, expected;
    if (cwd[0] != '/' || !cwd[1] || fstat(target, &expected) ||
        expected.st_uid != geteuid() || (expected.st_mode & 0700) != 0700 ||
        (expected.st_mode & 07022)) return false;
    int fd = open("/", DIR_FLAGS);
    if (fd < 0) return false;
    if (fstat(fd, &st) || (st.st_mode & 0022)) { close(fd); return false; }
    uid_t root_owner = st.st_uid;
    for (const char *p = cwd + 1; *p;) {
        size_t n = strcspn(p, "/");
        char name[NAME_MAX + 1];
        if (!n || n > NAME_MAX) { close(fd); return false; }
        memcpy(name, p, n);
        name[n] = 0;
        int next = openat(fd, name, DIR_FLAGS);
        close(fd);
        if (next < 0) return false;
        fd = next;
        if (fstat(fd, &st) || (st.st_uid != root_owner && st.st_uid != geteuid()) ||
            ((st.st_mode & 0022) && !(st.st_uid == root_owner && (st.st_mode & S_ISVTX)))) {
            close(fd);
            return false;
        }
        p += n;
        if (*p) p++;
    }
    bool same = st.st_dev == expected.st_dev && st.st_ino == expected.st_ino;
    close(fd);
    return same;
}

static uint64_t publish(const uint8_t *destination, size_t size,
                                  const uint8_t *plan, size_t length,
                                  uint64_t dry_run, uint64_t allow_lando, const uint8_t *cwd_expected, size_t cwd_len) {
    uint8_t cwd[PATH_MAX], current[PATH_MAX];
    if (!leaf((const char *)destination, size, true) || !lando_template_cwd_v1(cwd, sizeof cwd)) return TARGET;
    if (cwd_expected && (strlen((char *)cwd) != cwd_len || memcmp(cwd, cwd_expected, cwd_len))) return TARGET;
    const char *base = strrchr((char *)cwd, '/') + 1;
    if (!strcasecmp(base, ".lando") && component((const char *)destination, size, "scripts")) return TARGET;
    char target[NAME_MAX + 1] = {0};
    memcpy(target, destination, size);
    struct file files[MAX_FILES] = {0};
    size_t count = parse(plan, length, files, allow_lando == 1);
    if (!count) return PLAN;
    if (dry_run == 2) return OK; // Synthetic missing target for validation without a folder.

    int parent = open(".", DIR_FLAGS);
    if (parent < 0) return IO;
    struct stat st;
    uint64_t result = TARGET;
    if (cwd_expected && !owned_path((char *)cwd, parent))
        goto done;
    if (!fstatat(parent, target, &st, AT_SYMLINK_NOFOLLOW) || errno != ENOENT) goto done;
    if (dry_run) {
        result = OK;
        goto done;
    }

    // A private wrapper anchors the rename source even if the wrapper name moves.
    result = IO;
    uint64_t nonce;
    if (getrandom(&nonce, sizeof nonce, 0) != sizeof nonce) goto done;
    char stage[40];
    snprintf(stage, sizeof stage, ".lando-create-%016llx", (unsigned long long)nonce);
    if (mkdirat(parent, stage, 0700)) goto done;
    int wrapper = openat(parent, stage, O_PATH | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
    if (wrapper < 0) goto done;
    if (fstat(wrapper, &st) || st.st_uid != geteuid() || (st.st_mode & 0077)) goto close_wrapper;
    if (mkdirat(wrapper, "project", 0755)) goto cleanup_wrapper;
    int root = openat(wrapper, "project", DIR_FLAGS);
    if (root < 0) goto cleanup_root;

    size_t opened = 0;
    for (size_t i = 0; i < count; i++) {
        struct file *f = &files[i];
        f->fd = root;
        if (*f->dir) {
            bool created = !mkdirat(root, f->dir, 0755);
            if (!created && errno != EEXIST) goto cleanup_files;
            f->fd = openat(root, f->dir, DIR_FLAGS);
            if (f->fd < 0) {
                if (created) unlinkat(root, f->dir, AT_REMOVEDIR);
                goto cleanup_files;
            }
        }
        opened++;
        if (!write_file(f) || (f->fd != root && fsync(f->fd))) goto cleanup_files;
    }
    if (fsync(root)) goto cleanup_files;
    if (!lando_template_cwd_v1(current, sizeof current) || strcmp((char *)cwd, (char *)current) ||
        (cwd_expected && !owned_path((char *)cwd, parent)) ||
        !same_directory(AT_FDCWD, ".", parent) || !same_directory(parent, stage, wrapper) ||
        !same_directory(wrapper, "project", root)) {
        result = TARGET;
        goto cleanup_files;
    }
    if (renameat2(wrapper, "project", parent, target, RENAME_NOREPLACE)) {
        if (errno == EEXIST || errno == ENOTEMPTY) result = TARGET;
        goto cleanup_files;
    }
    result = OK;

cleanup_files:
    // Never recurse over unrecognized entries, and never roll back a published tree.
    for (size_t i = 0; i < opened; i++) {
        struct file *f = &files[i];
        if (result != OK && f->created) unlinkat(f->fd, f->name, 0);
        if (f->fd != root) {
            close(f->fd);
            if (result != OK) unlinkat(root, f->dir, AT_REMOVEDIR);
        }
    }
    close(root);
cleanup_root:
    if (result != OK) unlinkat(wrapper, "project", AT_REMOVEDIR);
cleanup_wrapper:
    if (same_directory(parent, stage, wrapper)) unlinkat(parent, stage, AT_REMOVEDIR);
close_wrapper:
    close(wrapper);
    if (result == OK && fsync(parent)) result = PUBLISHED_UNSYNCED;
done:
    close(parent);
    return result;
}

// Count only ordinary entries, using an independent directory enumeration.
static bool entry_count(int parent, size_t expected) {
    int fd = openat(parent, ".", DIR_FLAGS);
    if (fd < 0) return false;
    DIR *dir = fdopendir(fd);
    if (!dir) { close(fd); return false; }
    size_t n = 0;
    struct dirent *item;
    errno = 0;
    while ((item = readdir(dir))) {
        if (strcmp(item->d_name, ".") && strcmp(item->d_name, "..") && ++n > expected) break;
    }
    bool ok = !item && !errno && n == expected;
    return !closedir(dir) && ok;
}

static bool matches_leaf(int dir, const struct file *file) {
    struct stat before, opened, current;
    if (fstatat(dir, file->name, &before, AT_SYMLINK_NOFOLLOW) || !S_ISREG(before.st_mode)) return false;
    int fd = openat(dir, file->name, O_RDONLY | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC);
    if (fd < 0) return false;
    bool ok = !fstat(fd, &opened) && S_ISREG(opened.st_mode) &&
        before.st_dev == opened.st_dev && before.st_ino == opened.st_ino &&
        opened.st_uid == geteuid() && opened.st_nlink == 1 &&
        (opened.st_mode & 07777) == 0644 && (uint64_t)opened.st_size == file->len;
    size_t offset = 0;
    uint8_t chunk[1024];
    while (ok && offset < file->len) {
        size_t left = file->len - offset;
        ssize_t got = read(fd, chunk, left < sizeof chunk ? left : sizeof chunk);
        if (got < 0 && errno == EINTR) continue;
        ok = got > 0 && !memcmp(chunk, file->data + offset, (size_t)got);
        if (ok) offset += (size_t)got;
    }
    ok = ok && !fstatat(dir, file->name, &current, AT_SYMLINK_NOFOLLOW) &&
        current.st_dev == opened.st_dev && current.st_ino == opened.st_ino &&
        current.st_ctim.tv_sec == opened.st_ctim.tv_sec &&
        current.st_ctim.tv_nsec == opened.st_ctim.tv_nsec;
    close(fd);
    return ok;
}

static bool starter_tree(int parent, const struct file *files, size_t count) {
    if (count != 7 || !entry_count(parent, 4)) return false;
    for (size_t i = 0; i < count; i++) {
        if (!*files[i].dir) {
            if (!matches_leaf(parent, &files[i])) return false;
            continue;
        }
        int child = openat(parent, files[i].dir, DIR_FLAGS);
        if (child < 0) return false;
        struct stat st;
        size_t entries = 0;
        for (size_t j = 0; j < count; j++) if (!strcmp(files[i].dir, files[j].dir)) entries++;
        bool ok = !fstat(child, &st) && st.st_uid == geteuid() && !(st.st_mode & 07022) &&
            entry_count(child, entries) && matches_leaf(child, &files[i]) &&
            same_directory(parent, files[i].dir, child);
        close(child);
        if (!ok) return false;
    }
    return true;
}

static uint64_t marker(int parent, bool empty) {
    struct stat st;
    // Match the empty recipe's YAML-first order. Keep Hugo's existing precedence.
    if (!fstatat(parent, empty ? ".lando.yml" : ".lando.ts", &st, AT_SYMLINK_NOFOLLOW))
        return empty ? EXISTS_YAML : EXISTS_TS;
    if (errno != ENOENT) return IO;
    if (!fstatat(parent, empty ? ".lando.ts" : ".lando.yml", &st, AT_SYMLINK_NOFOLLOW))
        return empty ? EXISTS_TS : EXISTS_YAML;
    return errno == ENOENT ? OK : IO;
}

static bool random_uuid(uint8_t *out) {
    uint8_t bytes[16];
    if (getrandom(bytes, sizeof bytes, 0) != sizeof bytes) return false;
    bytes[6] = (bytes[6] & 15) | 64;
    bytes[8] = (bytes[8] & 63) | 128;
    const char hex[] = "0123456789abcdef";
    size_t j = 0;
    for (size_t i = 0; i < sizeof bytes; i++) {
        if (i == 4 || i == 6 || i == 8 || i == 10) out[j++] = '-';
        out[j++] = hex[bytes[i] >> 4];
        out[j++] = hex[bytes[i] & 15];
    }
    return true;
}

uint64_t lando_template_receipt_id_v1(uint8_t *out, size_t size) {
    return size == 36 && random_uuid(out) ? OK : IO;
}

uint64_t lando_template_publish_v2(const uint8_t *destination, size_t size,
                                   const uint8_t *plan, size_t length,
                                   uint64_t dry_run, uint64_t allow_lando) {
    return publish(destination, size, plan, length, dry_run, allow_lando, NULL, 0);
}

uint64_t lando_template_terminal_v1(void) {
    return isatty(STDIN_FILENO);
}

#else
#include <stddef.h>
#include <stdint.h>

uint64_t lando_template_terminal_v1(void) { return 0; }
uint64_t lando_template_receipt_id_v1(uint8_t *out, size_t size) {
    (void)out; (void)size;
    return 1;
}
#if !defined(__APPLE__)
uint64_t lando_template_cwd_v1(uint8_t *out, size_t capacity) {
    (void)out;
    (void)capacity;
    return 0;
}
#endif

uint64_t lando_template_publish_v2(const uint8_t *destination, size_t size,
                                  const uint8_t *plan, size_t length,
                                  uint64_t mode, uint64_t allow_lando) {
    (void)destination;
    (void)size;
    (void)plan;
    (void)length;
    (void)mode;
    (void)allow_lando;
    return 1;
}
#endif

#if defined(__linux__) || defined(__APPLE__)
#include <regex.h>
uint64_t lando_template_matches_v1(const uint8_t *pattern, size_t size,
                                   const uint8_t *text, size_t length) {
    if (!size || size > 255 || length > 4096 || memchr(text, 0, length)) return 0;
    char expr[256] = {0}, value[4097] = {0};
    memcpy(expr, pattern, size);
    memcpy(value, text, length);
    regex_t re;
    if (regcomp(&re, expr, REG_EXTENDED | REG_NOSUB)) return 0;
    int result = regexec(&re, value, 0, NULL, 0);
    regfree(&re);
    return result == 0;
}
#else
uint64_t lando_template_matches_v1(const uint8_t *pattern, size_t size,
                                   const uint8_t *text, size_t length) {
    (void)pattern; (void)size; (void)text; (void)length;
    return 0;
}
#endif
uint64_t lando_template_publish_owned_v1(const uint8_t *destination, size_t size,
                                        const uint8_t *plan, size_t length, uint64_t dry_run,
                                        const uint8_t *cwd, size_t cwd_len) {
#if defined(__linux__)
    if (dry_run > 1 || !cwd || !cwd_len) return TARGET;
    return publish(destination, size, plan, length, dry_run, 0, cwd, cwd_len);
#elif defined(__APPLE__)
    char physical[PATH_MAX];
    uint8_t current[PATH_MAX];
    if (dry_run != 1 || !cwd || !cwd_len || cwd_len >= sizeof physical ||
        !destination || !leaf((const char *)destination, size, false) ||
        lando_template_cwd_v1(current, sizeof current) != cwd_len ||
        memcmp(current, cwd, cwd_len)) return TARGET;
    memcpy(physical, current, cwd_len + 1);
    const char *base = strrchr(physical, '/') + 1;
    if (!strcasecmp(base, ".lando") && component((const char *)destination, size, "scripts"))
        return TARGET;
    struct file files[MAX_FILES] = {0};
    if (!plan || !length || length > 65536 || parse(plan, length, files, false) != 7)
        return PLAN;
    char target[NAME_MAX + 1] = {0};
    memcpy(target, destination, size);
    return darwin_owned_preview(physical, target) ? OK : TARGET;
#else
    (void)destination; (void)size; (void)plan; (void)length;
    (void)dry_run; (void)cwd; (void)cwd_len;
    return 1;
#endif
}

// The anonymous inode leaves no staged pathname if interrupted before link.
#if defined(__linux__)
static uint64_t init_landofile(const uint8_t *cwd, size_t cwd_len,
                                    const uint8_t *starter, size_t starter_len,
                                    const uint8_t *body, size_t length,
                                    uint8_t *uuid, size_t uuid_len, bool empty) {
    uint8_t actual[PATH_MAX], path[PATH_MAX];
    size_t current = lando_template_cwd_v1(actual, sizeof actual);
    if (uuid_len != 36 || !length || length > 8192 || starter_len > 65536 ||
        !current || cwd_len < current || cwd_len >= sizeof path ||
        memcmp(cwd, actual, current)) return TARGET;
    memcpy(path, cwd, cwd_len);
    path[cwd_len] = 0;
    if (!permitted_path((char *)path, empty) || (empty && cwd_len != current)) return TARGET;
    int parent;
    if (cwd_len == current) {
        parent = open(".", DIR_FLAGS);
    } else {
        if (path[current] != '/' || !leaf((char *)path + current + 1, cwd_len - current - 1, true))
            return TARGET;
        int here = open(".", DIR_FLAGS);
        if (here < 0) return IO;
        parent = owned_path((char *)actual, here) ? openat(here, (char *)path + current + 1, DIR_FLAGS) : -1;
        close(here);
    }
    if (parent < 0) return TARGET;
    struct file files[MAX_FILES] = {0};
    size_t count = empty ? 0 : parse(starter, starter_len, files, false);
    uint64_t result = TARGET;
    if (!owned_path((char *)path, parent) || flock(parent, LOCK_EX | LOCK_NB)) goto done;
    result = marker(parent, empty);
    if (result != OK) goto done;
    result = TARGET;
    if (!(empty ? entry_count(parent, 0) : starter_tree(parent, files, count))) goto done;
    result = IO;
    if (!random_uuid(uuid)) goto done;
    int file = openat(parent, ".", O_TMPFILE | O_WRONLY | O_CLOEXEC, 0600);
    if (file < 0) goto done;
    if (!write_data(file, body, length)) goto close_file;
    result = TARGET;
    if (!owned_path((char *)path, parent) || !(empty ? entry_count(parent, 0) : starter_tree(parent, files, count))) goto close_file;
    result = marker(parent, empty);
    if (result != OK) goto close_file;
    if (linkat(file, "", parent, ".lando.yml", AT_EMPTY_PATH)) {
        result = errno == EEXIST ? EXISTS_YAML : IO;
        goto close_file;
    }
    // Never remove an observed publication. Report uncertain settlement.
    struct stat published, staged, alternate;
    bool synced = fsync(parent) == 0;
    struct file expected = {.name = ".lando.yml", .data = body, .len = length};
    bool settled = synced && !fstat(file, &staged) &&
        !fstatat(parent, ".lando.yml", &published, AT_SYMLINK_NOFOLLOW) &&
        published.st_dev == staged.st_dev && published.st_ino == staged.st_ino &&
        owned_path((char *)path, parent) && matches_leaf(parent, &expected) &&
        (!empty || entry_count(parent, 1));
    bool conflict = !fstatat(parent, ".lando.ts", &alternate, AT_SYMLINK_NOFOLLOW) || errno != ENOENT;
    result = settled && !conflict ? OK : PUBLISHED_UNSYNCED;
close_file:
    if (close(file) && result == OK) result = PUBLISHED_UNSYNCED;
done:
    close(parent);
    return result;
}
#endif

uint64_t lando_template_init_hugo_v1(const uint8_t *cwd, size_t cwd_len,
                                    const uint8_t *starter, size_t starter_len,
                                    const uint8_t *body, size_t length,
                                    uint8_t *uuid, size_t uuid_len) {
#if defined(__linux__)
    return init_landofile(cwd, cwd_len, starter, starter_len, body, length, uuid, uuid_len, false);
#else
    (void)cwd; (void)cwd_len; (void)starter; (void)starter_len;
    (void)body; (void)length; (void)uuid; (void)uuid_len;
    return 1;
#endif
}

uint64_t lando_template_init_empty_v1(const uint8_t *cwd, size_t cwd_len,
                                     const uint8_t *body, size_t length,
                                     uint8_t *uuid, size_t uuid_len) {
#if defined(__linux__)
    return init_landofile(cwd, cwd_len, NULL, 0, body, length, uuid, uuid_len, true);
#else
    (void)cwd; (void)cwd_len; (void)body; (void)length; (void)uuid; (void)uuid_len;
    return 1;
#endif
}
