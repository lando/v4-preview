// Linux publication primitive for small, non-secret, text-only starter plans.
// Blood owns template selection and rendering. All borrowed slices expire on return.
#if defined(__linux__)
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>
#include <strings.h>
#include <sys/random.h>
#include <sys/stat.h>
#include <unistd.h>

enum { OK, TARGET, PLAN, IO, PUBLISHED_UNSYNCED };
enum { MAX_FILES = 16, DIR_FLAGS = O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC };

static bool safe_ascii(const char *s, size_t n, bool allow_del) {
    for (size_t i = 0; i < n; i++)
        if (s[i] < ' ' || (unsigned char)s[i] > (allow_del ? 127 : 126) || s[i] == '\\') return false;
    return true;
}

static bool component(const char *s, size_t n, const char *name) {
    return strlen(name) == n && !strncasecmp(s, name, n);
}

uint64_t lando_template_cwd_v1(uint8_t *out, size_t capacity) {
    char *cwd = (char *)out;
    if (!capacity || !getcwd(cwd, capacity) || cwd[0] != '/') return 0;
    size_t len = strlen(cwd);
    if (!safe_ascii(cwd, len, false)) return 0;
    bool lando = false;
    const char *p = cwd + 1;
    while (*p) {
        size_t n = strcspn(p, "/");
        if (component(p, n, ".git") || (lando && component(p, n, "scripts"))) return 0;
        lando = component(p, n, ".lando");
        p += n;
        if (*p) p++;
    }
    return len;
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

static bool write_file(struct file *f) {
    int fd = openat(f->fd, f->name, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW | O_CLOEXEC, 0600);
    if (fd < 0) return false;
    f->created = true;
    size_t offset = 0;
    while (offset < f->len) {
        ssize_t n = write(fd, f->data + offset, f->len - offset);
        if (n < 0 && errno == EINTR) continue;
        if (n <= 0) break;
        offset += (size_t)n;
    }
    bool ok = offset == f->len && !fchmod(fd, 0644) && !fsync(fd);
    return !close(fd) && ok;
}

static bool same_directory(int parent, const char *name, int fd) {
    struct stat path, opened;
    return !fstatat(parent, name, &path, AT_SYMLINK_NOFOLLOW) && !fstat(fd, &opened) &&
           path.st_dev == opened.st_dev && path.st_ino == opened.st_ino;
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
    if (cwd_expected && (fstat(parent, &st) || st.st_uid != geteuid() || (st.st_mode & 07777) != 0700))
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
        (cwd_expected && (fstat(parent, &st) || st.st_uid != geteuid() || (st.st_mode & 07777) != 0700)) ||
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
uint64_t lando_template_cwd_v1(uint8_t *out, size_t capacity) {
    (void)out;
    (void)capacity;
    return 0;
}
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

uint64_t lando_template_publish_owned_v1(const uint8_t *destination, size_t size,
                                        const uint8_t *plan, size_t length, uint64_t dry_run,
                                        const uint8_t *cwd, size_t cwd_len) {
#if defined(__linux__)
    if (dry_run > 1 || !cwd || cwd_len <= 5 || memcmp(cwd, "/tmp/", 5)) return TARGET;
    return publish(destination, size, plan, length, dry_run, 0, cwd, cwd_len);
#else
    (void)destination; (void)size; (void)plan; (void)length;
    (void)dry_run; (void)cwd; (void)cwd_len;
    return 1;
#endif
}
