/* Linux-only host boundary. Never pass project arguments to a shell or run a
 * checkout filter. Checkout uses regular Git blobs and a separate index read. */
#define _GNU_SOURCE
#include <stdint.h>
#include <stddef.h>
#ifdef __linux__
#include "ordinary.h"
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <signal.h>
#include <stdbool.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/file.h>
#include <sys/mman.h>
#include <sys/prctl.h>
#include <sys/resource.h>
#include <sys/stat.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

#define PATH_CAP 1024
#define LIST_CAP 32768
#define BLOB_CAP (2 * 1024 * 1024)

static bool simple(const char *s, bool path) {
    if (!*s) return false;
    for (; *s; ++s) {
        unsigned char c = *s;
        if ((c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') ||
            (c >= '0' && c <= '9') || c == '-' || c == '_' || c == '.' ||
            (path && c == '/')) continue;
        return false;
    }
    return true;
}

static bool child_path(char *out, const char *root, const char *name) {
    int n = snprintf(out, PATH_CAP, "%s/%s", root, name);
    return n > 0 && n < PATH_CAP;
}

// Check every ancestor, including lexical identity. Allow root-owned /tmp's
// sticky directory, which cannot rename a user-owned child.
static bool system_owner(uid_t uid) {
    // A read-only host mount can map uid 0 to the overflow uid.
    return uid == 0 || (uid == 65534 && uid != geteuid());
}

static bool safe_dir(const char *path) {
    char resolved[PATH_CAP], part[PATH_CAP];
    struct stat st;
    if (strlen(path) >= PATH_CAP || !simple(path, true) || path[0] != '/') return false;
    char *actual = realpath(path, NULL);
    bool match = actual && !strcmp(actual, path);
    free(actual);
    if (!match) return false;
    strcpy(resolved, path);
    size_t n = strlen(resolved);
    for (size_t i = 1; i <= n; ++i) {
        if (resolved[i] != '/' && resolved[i]) continue;
        memcpy(part, resolved, i);
        part[i] = 0;
        if (lstat(part, &st) || !S_ISDIR(st.st_mode) ||
            (!system_owner(st.st_uid) && st.st_uid != geteuid())) return false;
        if ((st.st_mode & 0022) && (!system_owner(st.st_uid) || !(st.st_mode & S_ISVTX))) return false;
    }
    return st.st_uid == geteuid() && !(st.st_mode & 0022);
}

static bool regular(struct stat *st) {
    return S_ISREG(st->st_mode) && st->st_uid == geteuid() &&
        !(st->st_mode & 0022) && st->st_nlink == 1;
}

static bool read_small(const char *path, char *out, size_t cap) {
    int fd = open(path, O_RDONLY | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC);
    struct stat st;
    if (fd < 0) return false;
    ssize_t n = -1;
    if (!fstat(fd, &st) && regular(&st) && st.st_size >= 0 && (uint64_t)st.st_size < cap) {
        n = read(fd, out, cap);
    }
    close(fd);
    if (n < 0 || (size_t)n >= cap || n != st.st_size || memchr(out, 0, (size_t)n)) return false;
    out[n] = 0;
    return true;
}

struct source_file {
    char content[4097];
    size_t length;
    char identity[256];
};

static bool stamp(const struct stat *st, char out[256]) {
    int n = snprintf(out, 256, "%ju:%ju:%ju:%jd:%ld:%jd:%ld",
        (uintmax_t)st->st_dev, (uintmax_t)st->st_ino, (uintmax_t)st->st_size,
        (intmax_t)st->st_ctim.tv_sec, st->st_ctim.tv_nsec,
        (intmax_t)st->st_mtim.tv_sec, st->st_mtim.tv_nsec);
    return n > 0 && n < 256;
}

static bool observe_source(const char *root, bool local, struct source_file *out) {
    char path[PATH_CAP], after[256];
    if (!child_path(path, root, local ? ".lando.local.yml" : ".lando.yml")) return false;
    int fd = open(path, O_RDONLY | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC);
    if (fd < 0) return false;
    struct stat before, current;
    bool ok = !fstat(fd, &before) && regular(&before) && before.st_size > 0 &&
        before.st_size < (off_t)sizeof out->content && stamp(&before, out->identity);
    size_t size = 0;
    while (ok && size < (size_t)before.st_size) {
        ssize_t n = read(fd, out->content + size, (size_t)before.st_size - size);
        if (n < 0 && errno == EINTR) continue;
        if (n <= 0) { ok = false; break; }
        size += (size_t)n;
    }
    ok = ok && !memchr(out->content, 0, size) && !fstat(fd, &current) && regular(&current) &&
         stamp(&current, after) && !strcmp(out->identity, after);
    close(fd);
    out->length = size;
    return ok;
}

uint64_t lando_worktree_source_v1(const uint8_t *root_arg, size_t root_len, uint64_t local,
                                 uint8_t *out, size_t out_len) {
    if (!lando_ordinary_process() || !root_len || root_len >= PATH_CAP ||
        memchr(root_arg, 0, root_len) || local > 1) return 0;
    char root[PATH_CAP];
    memcpy(root, root_arg, root_len);
    root[root_len] = 0;
    struct source_file file;
    if (!safe_dir(root) || !observe_source(root, local != 0, &file)) return 0;
    size_t prefix = strlen(file.identity);
    if (prefix + 1 + file.length > out_len) return 0;
    memcpy(out, file.identity, prefix);
    out[prefix] = '\n';
    memcpy(out + prefix + 1, file.content, file.length);
    return prefix + 1 + file.length;
}

static bool absent(const char *path) {
    struct stat st;
    return lstat(path, &st) && errno == ENOENT;
}

static bool safe_metadata(const char *path, unsigned depth, unsigned *budget) {
    struct stat st;
    if (!*budget || depth > 16 || lstat(path, &st)) return false;
    --*budget;
    if (!S_ISDIR(st.st_mode)) return regular(&st);
    if (st.st_uid != geteuid() || (st.st_mode & 0022)) return false;
    DIR *dir = opendir(path);
    if (!dir) return false;
    bool ok = true;
    for (;;) {
        errno = 0;
        struct dirent *entry = readdir(dir);
        if (!entry) { ok = errno == 0; break; }
        if (!strcmp(entry->d_name, ".") || !strcmp(entry->d_name, "..")) continue;
        char child[PATH_CAP];
        if (!simple(entry->d_name, false) || !child_path(child, path, entry->d_name) ||
            !safe_metadata(child, depth + 1, budget)) { ok = false; break; }
    }
    closedir(dir);
    return ok;
}

static bool admit_repo(const char *common) {
    char path[PATH_CAP], config[1024];
    unsigned budget = 4096;
    if (!safe_metadata(common, 0, &budget) || !child_path(path, common, "config") ||
        !read_small(path, config, sizeof config)) return false;
    // Exactly the core settings written by ordinary SHA-1 git init.
    if (strcmp(config, "[core]\n\trepositoryformatversion = 0\n\tfilemode = true\n\tbare = false\n\tlogallrefupdates = true\n") &&
        strcmp(config, "[core]\n\trepositoryformatversion = 0\n\tfilemode = false\n\tbare = false\n\tlogallrefupdates = true\n")) return false;
    const char *blocked[] = {"config.worktree", "objects/info/alternates", "objects/info/http-alternates",
        "refs/replace", "info/attributes", "info/sparse-checkout", "shallow"};
    for (size_t i = 0; i < sizeof blocked / sizeof *blocked; ++i)
        if (!child_path(path, common, blocked[i]) || !absent(path)) return false;
    return true;
}

// Git output stays bounded and off the caller's terminal. No caller-supplied
// environment, path lookup, shell, pager, network protocol or maintenance.
static int git(const char *root, const char *const *args, char *out, size_t cap) {
    const char *argv[32] = {"/usr/bin/git", "--no-pager", "-C", root,
        "-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false",
        "-c", "core.attributesFile=/dev/null", "-c", "submodule.recurse=false",
        "-c", "gc.auto=0", "-c", "maintenance.auto=false"};
    size_t n = 0;
    while (argv[n]) ++n;
    for (size_t i = 0; args[i]; ++i) {
        if (n >= sizeof argv / sizeof *argv - 1) return -1;
        argv[n++] = args[i];
    }
    char *const env[] = {"PATH=/usr/bin:/bin", "LC_ALL=C", "GIT_CONFIG_NOSYSTEM=1",
        "GIT_CONFIG_GLOBAL=/dev/null", "GIT_ALLOW_PROTOCOL=", "GIT_NO_LAZY_FETCH=1",
        "GIT_NO_REPLACE_OBJECTS=1", "GIT_TERMINAL_PROMPT=0", "GIT_OPTIONAL_LOCKS=0", NULL};
    int fd = memfd_create("lando-worktree-git", MFD_CLOEXEC);
    if (fd < 0) return -1;
    pid_t pid = fork();
    if (pid == 0) {
        const struct rlimit limit = {BLOB_CAP + 1, BLOB_CAP + 1};
        int null = open("/dev/null", O_RDWR | O_CLOEXEC);
        if (null < 0 || prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) || setrlimit(RLIMIT_FSIZE, &limit) ||
            dup2(null, STDIN_FILENO) < 0 ||
            dup2(fd, STDOUT_FILENO) < 0 || dup2(null, STDERR_FILENO) < 0 ||
            close_range(3, ~0U, 0)) _exit(126);
        execve(argv[0], (char *const *)argv, env);
        _exit(126);
    }
    int status;
    pid_t done = -1;
    if (pid > 0) {
        const struct timespec delay = {.tv_nsec = 10000000};
        for (int i = 0; i < 3000; ++i) {
            done = waitpid(pid, &status, WNOHANG);
            if (done == pid || (done < 0 && errno != EINTR)) break;
            nanosleep(&delay, NULL);
        }
        if (done != pid) {
            kill(pid, SIGKILL);
            while (waitpid(pid, &status, 0) < 0 && errno == EINTR) {}
        }
    }
    ssize_t size = -1;
    struct stat st;
    if (done == pid && pid > 0 && WIFEXITED(status) && WEXITSTATUS(status) == 0 &&
        !fstat(fd, &st) && (uint64_t)st.st_size < cap &&
        lseek(fd, 0, SEEK_SET) == 0) size = read(fd, out, cap);
    close(fd);
    if (size < 0 || size != st.st_size) return -1;
    out[size] = 0;
    return (int)size;
}

static bool link_matches(const char *root, const char *common) {
    char file[PATH_CAP], data[PATH_CAP + 16], gitdir[PATH_CAP], prefix[PATH_CAP];
    if (!safe_dir(root) || !child_path(file, root, ".git") ||
        !read_small(file, data, sizeof data) || strncmp(data, "gitdir: ", 8) ||
        !child_path(prefix, common, "worktrees/")) return false;
    size_t n = strlen(data);
    if (n < 10 || data[n-1] != '\n' || n-9 >= PATH_CAP) return false;
    data[n-1] = 0;
    strcpy(gitdir, data+8);
    size_t len = strlen(prefix);
    if (strncmp(gitdir, prefix, len) || !simple(gitdir+len, false) ||
        !strcmp(gitdir+len, ".") || !strcmp(gitdir+len, "..") ||
        !child_path(file, gitdir, "commondir") || !read_small(file, data, sizeof data) ||
        strcmp(data, "../..\n") || !child_path(file, gitdir, "config.worktree") || !absent(file) ||
        !child_path(file, gitdir, "gitdir") || !read_small(file, data, sizeof data)) return false;
    char expected[PATH_CAP + 16];
    snprintf(expected, sizeof expected, "%s/.git\n", root);
    return !strcmp(data, expected);
}

static bool oid(const char *s) {
    if (strlen(s) != 40) return false;
    return strspn(s, "0123456789abcdef") == 40;
}

// Validate all rows before exposing them or selecting a duplicate.
static bool validate_list(char *list, size_t size, const char *main, const char *common,
                          const char *requested, const char *target, bool *duplicate,
                          const char *expected_head, const char *expected_branch) {
    char sibling[PATH_CAP];
    strcpy(sibling, main);
    *strrchr(sibling, '/') = 0;
    size_t prefix = strlen(sibling);
    char *end = list + size;
    bool found = false, first = true;
    for (char *field = list; field < end;) {
        if (strncmp(field, "worktree ", 9)) return false;
        const char *path = field + 9;
        if (first ? strcmp(path, main) != 0 :
            (strncmp(path, sibling, prefix) || path[prefix] != '/' ||
             strchr(path+prefix+1, '/') || !link_matches(path, common))) return false;
        found |= strcmp(path, requested) == 0;
        bool is_target = target && strcmp(path, target) == 0;
        *duplicate |= is_target;
        field += strlen(field) + 1;
        if (field >= end || strncmp(field, "HEAD ", 5) || !oid(field+5) ||
            (is_target && expected_head && strcmp(field+5, expected_head))) return false;
        field += strlen(field) + 1;
        if (field >= end || strncmp(field, "branch refs/heads/", 18) || !simple(field+18, false) ||
            (is_target && expected_branch && strcmp(field+18, expected_branch))) return false;
        field += strlen(field) + 1;
        if (field >= end || *field) return false;
        ++field;
        first = false;
    }
    return found;
}

static bool write_new(int dir, const char *file, const char *data, size_t size) {
    int fd = openat(dir, file, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW | O_CLOEXEC, 0600);
    if (fd < 0) return false;
    size_t offset = 0;
    while (offset < size) {
        ssize_t n = write(fd, data + offset, size - offset);
        if (n < 0 && errno == EINTR) continue;
        if (n <= 0) break;
        offset += (size_t)n;
    }
    return close(fd) == 0 && offset == size;
}

// Flat regular-file trees only. Read every blob before creating the worktree.
struct file { const char *name; char *data; size_t size; };
static bool files_at_head(const char *main, const char *head, char *tree, struct file *files, size_t *count) {
    int size = git(main, (const char *[]){"ls-tree", "-rz", head, NULL}, tree, LIST_CAP);
    if (size <= 0 || tree[size-1]) return false;
    size_t total = 0;
    bool lando = false;
    for (char *row = tree; row < tree + size; row += strlen(row) + 1) {
        if (*count == 64 || strlen(row) < 54 || strncmp(row, "100644 blob ", 12) || row[52] != '\t') return false;
        const char *name = row+53;
        if (!simple(name, false) || strlen(name) > 128 || !strcmp(name, ".") || !strcmp(name, "..") ||
            !strcasecmp(name, ".git") || !strcmp(name, ".gitattributes") ||
            (!strncmp(name, ".lando", 6) && strcmp(name, ".lando.yml"))) return false;
        char object[41];
        memcpy(object, row+12, 40);
        object[40] = 0;
        if (!oid(object)) return false;
        char *blob = malloc(BLOB_CAP + 1);
        if (!blob) return false;
        int n = git(main, (const char *[]){"cat-file", "blob", object, NULL}, blob, BLOB_CAP + 1);
        if (n < 0 || (total += (size_t)n) > BLOB_CAP) { free(blob); return false; }
        files[(*count)++] = (struct file){name, blob, (size_t)n};
        if (!strcmp(name, ".lando.yml")) lando = true;
    }
    return lando;
}

static bool empty_root(const char *parent, const uint8_t *arg, size_t length) {
    char path[PATH_CAP];
    if (!length || length >= sizeof path || memchr(arg, 0, length)) return false;
    memcpy(path, arg, length);
    path[length] = 0;
    size_t prefix = strlen(parent);
    if (length <= prefix + 1 || strncmp(path, parent, prefix) || path[prefix] != '/') return false;
    const char *name = path + prefix + 1;
    return simple(name, false) && strcmp(name, ".") && strcmp(name, "..") && absent(path);
}

static bool directory_current(int fd, const char *path) {
    struct stat held, named;
    return safe_dir(path) && !fstat(fd, &held) && !lstat(path, &named) &&
        held.st_dev == named.st_dev && held.st_ino == named.st_ino;
}

static bool repository_current(int lock, const char *common) {
    return directory_current(lock, common) && admit_repo(common);
}

static bool source_matches(const char *main, const char *witnesses, const struct file *committed) {
    const char *local = strchr(witnesses, '\n');
    struct source_file file;
    if (!local || !committed || !observe_source(main, false, &file) ||
        strlen(file.identity) != (size_t)(local - witnesses) ||
        memcmp(file.identity, witnesses, (size_t)(local - witnesses)) ||
        file.length != committed->size || memcmp(file.content, committed->data, file.length)) return false;
    ++local;
    if (strcmp(local, "-")) return observe_source(main, true, &file) && !strcmp(file.identity, local);
    char path[PATH_CAP];
    return child_path(path, main, ".lando.local.yml") && absent(path);
}

// Result: 0 refusal, 1 list/created (NUL-delimited porcelain), 2 verified
// duplicate, 3 mutation attempted but not confirmed. No cleanup guesses.
uint64_t lando_worktree_v1(const uint8_t *root_arg, size_t root_len, const uint8_t *slug_arg,
                          size_t slug_len, const uint8_t *body, size_t body_len,
                          const uint8_t *witness_arg, size_t witness_len, const uint8_t *data, size_t data_len, const uint8_t *conf, size_t conf_len,
                          uint8_t *output, size_t output_len) {
    if (!lando_ordinary_process() || !root_len || root_len >= PATH_CAP || slug_len > 40 ||
        body_len > 4096 || witness_len >= 513 ||
        (witness_len && memchr(witness_arg, 0, witness_len)) || output_len < LIST_CAP + 1 ||
        memchr(root_arg, 0, root_len) || (slug_len && memchr(slug_arg, 0, slug_len))) return 0;
    struct stat st;
    const char *trusted[] = {"/usr", "/usr/bin", "/usr/bin/git"};
    for (size_t i = 0; i < sizeof trusted / sizeof *trusted; ++i) {
        if (lstat(trusted[i], &st) || !(i == 2 ? S_ISREG(st.st_mode) : S_ISDIR(st.st_mode)) ||
            !system_owner(st.st_uid) || (st.st_mode & 06022)) return 0;
    }
    char root[PATH_CAP], main[PATH_CAP], common[PATH_CAP], original[PATH_CAP], target[PATH_CAP];
    memcpy(root, root_arg, root_len); root[root_len] = 0;
    if (!safe_dir(root) || !child_path(common, root, ".git")) return 0;
    strcpy(main, root);
    if (!safe_dir(common)) {
        if (slug_len || !read_small(common, original, sizeof original) ||
            strncmp(original, "gitdir: ", 8)) return 0;
        char *suffix = strstr(original+8, "/.git/worktrees/");
        if (!suffix || (size_t)(suffix-original-8) >= sizeof main) return 0;
        *suffix = 0;
        strcpy(main, original+8);
        if (!safe_dir(main) || !child_path(common, main, ".git")) return 0;
    }
    char parent[PATH_CAP];
    strcpy(parent, main);
    *strrchr(parent, '/') = 0;
    if (!safe_dir(common) || !safe_dir(parent) ||
        !empty_root(parent, data, data_len) || !empty_root(parent, conf, conf_len)) return 0;
    int lock = open(common, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
    if (lock < 0) return 0;
    uint64_t result = 0;
    struct file files[64];
    size_t count = 0;
    if (flock(lock, (slug_len ? LOCK_EX : LOCK_SH) | LOCK_NB) || !repository_current(lock, common)) goto done;
    char slug[41];
    if (slug_len) {
        memcpy(slug, slug_arg, slug_len); slug[slug_len] = 0;
        if (!simple(slug, false) || slug[0] == '-') goto done;
        if (snprintf(target, sizeof target, "%s-%s", main, slug) >= PATH_CAP) goto done;
    }
    char *list = (char *)output;
    const char *const list_args[] = {"worktree", "list", "--porcelain", "-z", NULL};
    int n = git(main, list_args, list, LIST_CAP);
    bool duplicate = false;
    if (n <= 0 || list[n-1] || !validate_list(list, (size_t)n, main, common, root,
                                             slug_len ? target : NULL, &duplicate, NULL, NULL) ||
        !repository_current(lock, common) || !empty_root(parent, data, data_len) ||
        !empty_root(parent, conf, conf_len)) goto done;
    if (!slug_len) { result = ((uint64_t)n << 8) | 1; goto done; }
    if (duplicate) { result = 2; goto done; }
    char parent_git[PATH_CAP];
    if (!child_path(parent_git, parent, ".git") || !absent(parent_git) || !absent(target) || !body_len) goto done;
    const char *line = list + strlen(list) + 1;
    char head[41], tree[LIST_CAP], ignored[LIST_CAP];
    memcpy(head, line + 5, 40); head[40] = 0;
    if (!files_at_head(main, head, tree, files, &count)) goto done;
    const struct file *canonical = NULL;
    for (size_t i = 0; i < count; ++i)
        if (!strcmp(files[i].name, ".lando.yml")) canonical = &files[i];
    char witnesses[513];
    memcpy(witnesses, witness_arg, witness_len);
    witnesses[witness_len] = 0;
    // Hold our adapter lock, pin the checked branch observation, and repeat
    // provenance and source checks immediately before registering the target.
    // Other Git processes and same-uid writers do not take this lock.
    if (!repository_current(lock, common) ||
        git(main, list_args, ignored, sizeof ignored) != n || memcmp(list, ignored, (size_t)n) ||
        !repository_current(lock, common) || !safe_dir(main) || !safe_dir(parent) ||
        !absent(parent_git) || !absent(target) || !empty_root(parent, data, data_len) ||
        !empty_root(parent, conf, conf_len) || !source_matches(main, witnesses, canonical)) goto done;
    result = 3;
    if (git(main, (const char *[]){"worktree", "add", "--quiet", "--no-track", "--no-checkout",
                                  "-b", slug, "--", target, head, NULL}, ignored, sizeof ignored) < 0 ||
        !link_matches(target, common) || !repository_current(lock, common)) goto done;
    int dir = open(target, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
    if (dir < 0) goto done;
    bool ok = directory_current(dir, target) && link_matches(target, common) &&
        git(target, (const char *[]){"read-tree", head, NULL}, ignored, sizeof ignored) >= 0 &&
        directory_current(dir, target) && link_matches(target, common) && repository_current(lock, common);
    for (size_t i = 0; i < count && ok; ++i)
        ok = write_new(dir, files[i].name, files[i].data, files[i].size);
    if (ok) ok = write_new(dir, ".lando.local.yml", (const char *)body, body_len);
    struct source_file observed;
    if (ok && repository_current(lock, common) && link_matches(target, common)) {
        n = git(main, list_args, list, LIST_CAP);
        duplicate = false;
        if (n > 0 && !list[n-1] && validate_list(list, (size_t)n, main, common, target, target, &duplicate, head, slug) &&
            directory_current(dir, target) &&
            repository_current(lock, common) && empty_root(parent, data, data_len) &&
            empty_root(parent, conf, conf_len) && source_matches(main, witnesses, canonical) &&
            observe_source(target, false, &observed) && observed.length == canonical->size &&
            !memcmp(observed.content, canonical->data, observed.length) &&
            observe_source(target, true, &observed) && observed.length == body_len &&
            !memcmp(observed.content, body, body_len))
            result = ((uint64_t)n << 8) | 1;
    }
    close(dir);
done:
    for (size_t i = 0; i < count; ++i) free(files[i].data);
    close(lock);
    return result;
}
#else
uint64_t lando_worktree_source_v1(const uint8_t *root, size_t n, uint64_t local,
                                 uint8_t *out, size_t len) {
    (void)root; (void)n; (void)local; (void)out; (void)len;
    return 0;
}
uint64_t lando_worktree_v1(const uint8_t *root, size_t nr, const uint8_t *slug, size_t ns,
                          const uint8_t *body, size_t nb, const uint8_t *witness, size_t nw,
                          const uint8_t *data, size_t nd,
                          const uint8_t *conf, size_t nc, uint8_t *out, size_t no) {
    (void)root; (void)nr; (void)slug; (void)ns; (void)body; (void)nb; (void)out; (void)no;
    (void)witness; (void)nw; (void)data; (void)nd; (void)conf; (void)nc;
    return 0;
}
#endif
