// Publication and preview for small, non-secret, text-only starter plans.
// Blood owns template selection and rendering. All borrowed slices expire on return.
#if defined(__linux__)
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>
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

static bool permitted_path(const char *path) {
    if (path[0] != '/' || !safe_ascii(path, strlen(path), false)) return false;
    bool lando = false;
    const char *p = path + 1;
    while (*p) {
        size_t n = strcspn(p, "/");
        if (component(p, n, ".git") || (lando && component(p, n, "scripts"))) return false;
        lando = component(p, n, ".lando");
        p += n;
        if (*p) p++;
    }
    return true;
}

uint64_t lando_template_cwd_v1(uint8_t *out, size_t capacity) {
    char *cwd = (char *)out;
    if (!capacity || !getcwd(cwd, capacity) || !permitted_path(cwd)) return 0;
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
static bool write_mode(int fd, const uint8_t *data, size_t length, mode_t mode) {
    size_t offset = 0;
    while (offset < length) {
        ssize_t n = write(fd, data + offset, length - offset);
        if (n < 0 && errno == EINTR) continue;
        if (n <= 0) return false;
        offset += (size_t)n;
    }
    return !fchmod(fd, mode) && !fsync(fd);
}

static bool write_data(int fd, const uint8_t *data, size_t length) {
    return write_mode(fd, data, length, 0644);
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

static uint64_t marker(int parent) {
    struct stat st;
    if (!fstatat(parent, ".lando.yml", &st, AT_SYMLINK_NOFOLLOW)) return EXISTS_YAML;
    if (errno != ENOENT) return IO;
    if (!fstatat(parent, ".lando.ts", &st, AT_SYMLINK_NOFOLLOW)) return EXISTS_TS;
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

#if defined(__linux__)
enum {
    INIT_PACKET_LIMIT = 1048576, INIT_SKIPPED = 16, INIT_OTHER_JOURNAL = 17,
    INIT_PERMISSION = 18, INIT_INVALID_PATH = 19, INIT_REVIEW_CHANGED = 20,
};
enum { UNREVIEWED, REVIEWED_FULL, REVIEWED_REDUCED, REVIEW_ONLY };
static const char init_journal[] = "native-init.plan";

static int open_init_directory(const char *path, mode_t mode) {
    if (path[0] != '/' || !path[1]) return -1;
    int fd = open("/", DIR_FLAGS);
    for (const char *part = path + 1; fd >= 0 && *part;) {
        size_t size = strcspn(part, "/");
        if (size > NAME_MAX || !size || (size == 1 && part[0] == '.') ||
            (size == 2 && !memcmp(part, "..", 2))) {
            close(fd);
            errno = size > NAME_MAX ? ENAMETOOLONG : EINVAL;
            return -1;
        }
        char name[NAME_MAX + 1] = {0};
        memcpy(name, part, size);
        int next = openat(fd, name, DIR_FLAGS);
        if (next < 0 && errno == ENOENT && mode != 0) {
            if (!mkdirat(fd, name, mode) || errno == EEXIST) next = openat(fd, name, DIR_FLAGS);
        }
        close(fd);
        fd = next;
        part += size;
        if (*part) part++;
    }
    return fd;
}

static bool init_directory_current(const char *path, int fd) {
    int current = open_init_directory(path, 0);
    if (current < 0) return false;
    struct stat a, b;
    bool same = !fstat(fd, &a) && !fstat(current, &b) &&
        a.st_dev == b.st_dev && a.st_ino == b.st_ino;
    close(current);
    return same;
}

static int init_file_parent(int root, const struct file *file, bool create) {
    if (!*file->dir) return root;
    int fd = openat(root, file->dir, DIR_FLAGS);
    if (fd < 0 && errno == ENOENT && create) {
        if (!mkdirat(root, file->dir, 0755) || errno == EEXIST) fd = openat(root, file->dir, DIR_FLAGS);
    }
    return fd;
}

static bool scaffold_present(int root, struct file *files, size_t count, bool *present) {
    struct stat st;
    for (size_t i = 0; i + 1 < count; i++) {
        int fd = init_file_parent(root, &files[i], false);
        if (fd < 0) {
            if (errno == ENOENT) continue;
            return false;
        }
        int status = fstatat(fd, files[i].name, &st, AT_SYMLINK_NOFOLLOW);
        int error = errno;
        if (fd != root) close(fd);
        if (!status) *present = true;
        else if (error != ENOENT) return false;
    }
    return true;
}

static bool apply_init_packet(int root, const char *path, struct file *files, size_t count,
                              bool recovering, bool *published) {
    struct stat st;
    for (size_t i = 0; i < count; i++) {
        if (!init_directory_current(path, root) || !fstatat(root, ".lando.ts", &st, AT_SYMLINK_NOFOLLOW) ||
            errno != ENOENT) return false;
        int dir = init_file_parent(root, &files[i], true);
        if (dir < 0) return false;
        bool ok = false;
        if (!fstatat(dir, files[i].name, &st, AT_SYMLINK_NOFOLLOW)) {
            ok = recovering && matches_leaf(dir, &files[i]);
        } else if (errno == ENOENT) {
            int fd = openat(dir, ".", O_TMPFILE | O_WRONLY | O_CLOEXEC, 0600);
            if (fd >= 0) {
                ok = write_data(fd, files[i].data, files[i].len) && init_directory_current(path, root) &&
                    (dir == root || same_directory(root, files[i].dir, dir)) &&
                    !linkat(fd, "", dir, files[i].name, AT_EMPTY_PATH);
                if (ok) *published = true;
                close(fd);
            }
        }
        if (ok) ok = !fsync(dir);
        if (dir != root) close(dir);
        if (!ok) return false;
    }
    return !fsync(root);
}

static bool exact_bytes(int fd, uint8_t *out, size_t size) {
    while (size) {
        ssize_t n = read(fd, out, size);
        if (n < 0 && errno == EINTR) continue;
        if (n <= 0) return false;
        out += (size_t)n;
        size -= (size_t)n;
    }
    return true;
}

struct init_anchor { uint64_t version, device, inode; };

static bool clear_init_journal(int state, int journal) {
    return same_directory(state, init_journal, journal) &&
        !unlinkat(state, init_journal, 0) && !fsync(state);
}

static bool init_generation(int state) {
    uint8_t token[37];
    if (!random_uuid(token)) return false;
    token[36] = '\n';
    char pending[sizeof "generation." + 36];
    snprintf(pending, sizeof pending, "generation.%.*s", 36, (const char *)token);
    int fd = openat(state, ".", O_TMPFILE | O_WRONLY | O_CLOEXEC, 0600);
    if (fd < 0) return false;
    bool linked = write_mode(fd, token, sizeof token, 0600) &&
        !linkat(fd, "", state, pending, AT_EMPTY_PATH);
    close(fd);
    if (!linked) return false;
    if (!renameat(state, pending, state, "generation")) return true;
    unlinkat(state, pending, 0);
    return false;
}

static bool recover_init(int root, const char *path, int state, int journal, struct init_anchor expected) {
    struct stat st;
    struct init_anchor anchor;
    if (fstat(journal, &st) || !S_ISREG(st.st_mode) || st.st_uid != geteuid() ||
        (st.st_mode & 07777) != 0600 || st.st_nlink != 1 ||
        st.st_size <= (off_t)sizeof anchor || st.st_size > INIT_PACKET_LIMIT ||
        !exact_bytes(journal, (uint8_t *)&anchor, sizeof anchor) ||
        anchor.version != expected.version || anchor.device != expected.device || anchor.inode != expected.inode) return false;
    size_t length = (size_t)st.st_size - sizeof anchor;
    uint8_t *packet = malloc(length);
    if (!packet) return false;
    struct file files[MAX_FILES] = {0};
    size_t count = exact_bytes(journal, packet, length) ? parse(packet, length, files, true) : 0;
    bool published = false;
    bool ok = count && !*files[count - 1].dir && !strcmp(files[count - 1].name, ".lando.yml") &&
        apply_init_packet(root, path, files, count, true, &published) &&
        init_generation(state) && clear_init_journal(state, journal);
    free(packet);
    return ok;
}
#endif

uint64_t lando_template_init_batch_v1(const uint8_t *target, size_t target_len,
    const uint8_t *store, size_t store_len, const uint8_t *packet, size_t length, uint64_t review) {
#if defined(__linux__)
    char path[PATH_MAX] = {0}, state_path[PATH_MAX] = {0};
    struct file files[MAX_FILES] = {0};
    if (!target_len || target_len >= sizeof path || !store_len || store_len >= sizeof state_path ||
        !length || length > INIT_PACKET_LIMIT - sizeof(struct init_anchor)) return TARGET;
    size_t count = parse(packet, length, files, true);
    if (!count || *files[count - 1].dir || strcmp(files[count - 1].name, ".lando.yml")) return PLAN;
    memcpy(path, target, target_len);
    memcpy(state_path, store, store_len);
    if (memchr(target, 0, target_len) || memchr(store, 0, store_len)) return TARGET;
    int root = open_init_directory(path, review == REVIEW_ONLY ? 0 : 0755);
    if (review == REVIEW_ONLY) {
        if (root < 0) return errno == ENOENT ? OK : errno == ENAMETOOLONG ? INIT_INVALID_PATH : TARGET;
        bool skipped = false;
        uint64_t verdict = marker(root);
        if (verdict == OK) verdict = scaffold_present(root, files, count, &skipped)
            ? (skipped ? INIT_SKIPPED : OK) : PLAN;
        close(root);
        return verdict;
    }
    if (root < 0) return errno == ENAMETOOLONG ? INIT_INVALID_PATH : TARGET;
    uint64_t result = TARGET;
    int state = -1, journal = -1;
    struct stat st;
    if (flock(root, LOCK_EX) || !init_directory_current(path, root) || fstat(root, &st)) goto done;
    struct init_anchor anchor = { 1, st.st_dev, st.st_ino };
    state = open_init_directory(state_path, 0);
    if (state >= 0) {
        if (!init_directory_current(state_path, state) || fstat(state, &st) ||
            st.st_uid != geteuid() || (st.st_mode & 0077)) goto done;
        result = INIT_OTHER_JOURNAL;
        if (!fstatat(state, "transaction.json", &st, AT_SYMLINK_NOFOLLOW) || errno != ENOENT) goto done;
        journal = openat(state, init_journal, O_RDONLY | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC);
        if (journal >= 0) {
            if (!recover_init(root, path, state, journal, anchor)) goto done;
            close(journal);
            journal = -1;
        } else if (errno != ENOENT) goto done;
    } else if (errno != ENOENT) {
        if (errno == ENAMETOOLONG) result = INIT_INVALID_PATH;
        goto done;
    }
    result = marker(root);
    if (result != OK) goto done;
    bool skipped = false;
    result = PLAN;
    if (!scaffold_present(root, files, count, &skipped)) goto done;
    if ((review == REVIEWED_REDUCED && !skipped) || (review == REVIEWED_FULL && skipped)) {
        result = INIT_REVIEW_CHANGED;
        goto done;
    }
    result = IO;
    if (state < 0) state = open_init_directory(state_path, 0700);
    if (state < 0 || !init_directory_current(state_path, state) || fstat(state, &st) ||
        st.st_uid != geteuid() || (st.st_mode & 0077)) goto done;
    if (mkdirat(state, "staging", 0700) && errno != EEXIST) goto done;
    if (fstatat(state, "staging", &st, AT_SYMLINK_NOFOLLOW) || !S_ISDIR(st.st_mode) ||
        st.st_uid != geteuid() || (st.st_mode & 0077)) goto done;
    if (skipped) {
        packet = (const uint8_t *)files[count - 1].name;
        length = strlen(files[count - 1].name) + files[count - 1].len + 2;
    }
    size_t bytes = sizeof anchor + length;
    uint8_t *staged = malloc(bytes);
    result = IO;
    if (!staged) goto done;
    memcpy(staged, &anchor, sizeof anchor);
    memcpy(staged + sizeof anchor, packet, length);
    journal = openat(state, ".", O_TMPFILE | O_WRONLY | O_CLOEXEC, 0600);
    // The journal becomes reachable only as a complete inode. Recovery trusts
    // the committed intent, never an unflushed or partially written plan.
    bool prepared = journal >= 0 && write_mode(journal, staged, bytes, 0600) && init_directory_current(state_path, state) &&
        !linkat(journal, "", state, init_journal, AT_EMPTY_PATH) && !fsync(state);
    free(staged);
    if (!prepared) goto done;
    bool published = false;
    if (!apply_init_packet(root, path, skipped ? &files[count - 1] : files, skipped ? 1 : count, false, &published)) {
        if (errno == EACCES || errno == EPERM) result = INIT_PERMISSION;
        if (!published && !clear_init_journal(state, journal)) result = INIT_OTHER_JOURNAL;
        goto done;
    }
    if (!init_generation(state) || !clear_init_journal(state, journal)) goto done;
    result = skipped ? INIT_SKIPPED : OK;
done:
    if (journal >= 0) close(journal);
    if (state >= 0) close(state);
    close(root);
    return result;
#else
    (void)target; (void)target_len; (void)store; (void)store_len; (void)packet; (void)length;
    (void)review;
    return 1;
#endif
}

#if defined(__linux__)
enum { SKILL_ABSENT, SKILL_IO, SKILL_PATH, SKILL_STALE, SKILL_PRESENT };
static const char skill_name[] = "SKILL.md";
static const char *const skill_parts[] = {".agents", "skills", "lando"};

static int skill_parent(const char *root, bool create) {
    int dir = open_init_directory(root, 0);
    for (size_t i = 0; dir >= 0 && i < sizeof skill_parts / sizeof *skill_parts; i++) {
        int next = openat(dir, skill_parts[i], DIR_FLAGS);
        if (next < 0 && errno == ENOENT && create) {
            struct stat st;
            if (!fstat(dir, &st) && (!mkdirat(dir, skill_parts[i], st.st_mode & 0777) || errno == EEXIST))
                next = openat(dir, skill_parts[i], DIR_FLAGS);
        }
        close(dir);
        dir = next;
    }
    return dir;
}

static uint64_t skill_parent_error(void) {
    if (errno == ENOENT) return SKILL_ABSENT;
    if (errno == ENOTDIR || errno == ELOOP) return SKILL_PATH;
    return SKILL_IO;
}

static int skill_leaf(int dir) {
    return openat(dir, skill_name, O_RDONLY | O_NOFOLLOW | O_CLOEXEC | O_NONBLOCK);
}

static bool skill_parent_current(const char *path, int dir) {
    int current = skill_parent(path, false);
    if (current < 0) return false;
    struct stat a, b;
    bool same = !fstat(dir, &a) && !fstat(current, &b) &&
        a.st_dev == b.st_dev && a.st_ino == b.st_ino;
    close(current);
    return same;
}
#endif

uint64_t lando_template_skill_read_v1(const uint8_t *root, size_t root_len, uint8_t *out, size_t capacity) {
#if defined(__linux__)
    char path[PATH_MAX] = {0};
    if (root_len >= sizeof path || memchr(root, 0, root_len)) return SKILL_PATH;
    memcpy(path, root, root_len);
    int dir = skill_parent(path, false);
    if (dir < 0) return skill_parent_error();
    int fd = skill_leaf(dir);
    uint64_t result = SKILL_IO;
    if (fd < 0) {
        result = errno == ENOENT ? SKILL_ABSENT : errno == ELOOP ? SKILL_STALE : SKILL_IO;
    } else {
        struct stat st;
        uint8_t extra;
        if (!fstat(fd, &st) && S_ISREG(st.st_mode) && st.st_size >= 0) {
            size_t size = (size_t)st.st_size;
            result = SKILL_STALE;
            if (!capacity || (size == capacity && exact_bytes(fd, out, size) &&
                read(fd, &extra, 1) == 0 && skill_parent_current(path, dir) && same_directory(dir, skill_name, fd)))
                result = SKILL_PRESENT + size;
        }
        close(fd);
    }
    close(dir);
    return result;
#else
    (void)root; (void)root_len; (void)out; (void)capacity;
    return 1;
#endif
}

uint64_t lando_template_skill_write_v1(const uint8_t *root, size_t root_len,
    const uint8_t *before, size_t before_len, const uint8_t *after, size_t after_len, uint64_t replace) {
#if defined(__linux__)
    char path[PATH_MAX] = {0};
    if (root_len >= sizeof path || memchr(root, 0, root_len)) return SKILL_PATH;
    memcpy(path, root, root_len);
    int dir = skill_parent(path, true);
    if (dir < 0) return skill_parent_error();
    int current = -1, staged = -1;
    uint64_t result = SKILL_IO;
    mode_t mode = 0644;
    if (replace) {
        current = skill_leaf(dir);
        struct stat st;
        if (current < 0 || fstat(current, &st) || !S_ISREG(st.st_mode) || st.st_size < 0 ||
            (uint64_t)st.st_size != before_len) {
            result = SKILL_STALE;
            goto done;
        }
        mode = st.st_mode & 0777;
    }
    staged = openat(dir, ".", O_TMPFILE | O_WRONLY | O_CLOEXEC, 0600);
    if (staged < 0 || !write_mode(staged, after, after_len, mode)) goto done;
    if (!skill_parent_current(path, dir)) { result = SKILL_PATH; goto done; }
    if (replace) {
        uint8_t token[36], buffer[4096];
        char pending[sizeof ".lando-skill." + sizeof token];
        if (!random_uuid(token)) goto done;
        snprintf(pending, sizeof pending, ".lando-skill.%.*s", (int)sizeof token, (const char *)token);
        if (linkat(staged, "", dir, pending, AT_EMPTY_PATH)) goto done;
        size_t checked = 0;
        for (; checked < before_len;) {
            size_t size = before_len - checked;
            if (size > sizeof buffer) size = sizeof buffer;
            if (!exact_bytes(current, buffer, size) || memcmp(buffer, before + checked, size)) break;
            checked += size;
        }
        if (checked != before_len || read(current, buffer, 1) != 0 ||
            !same_directory(dir, skill_name, current) || !skill_parent_current(path, dir)) result = SKILL_STALE;
        else if (!renameat(dir, pending, dir, skill_name) && !fsync(dir)) result = SKILL_PRESENT;
        if (same_directory(dir, pending, staged)) unlinkat(dir, pending, 0);
    } else if (!linkat(staged, "", dir, skill_name, AT_EMPTY_PATH)) {
        if (!fsync(dir)) result = SKILL_PRESENT;
    } else if (errno == EEXIST) {
        result = SKILL_STALE;
    }
done:
    if (staged >= 0) close(staged);
    if (current >= 0) close(current);
    close(dir);
    return result;
#else
    (void)root; (void)root_len; (void)before; (void)before_len; (void)after; (void)after_len; (void)replace;
    return 1;
#endif
}
