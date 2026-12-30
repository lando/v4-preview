#define _GNU_SOURCE
#include "private_write.h"
#include <stddef.h>
#include <string.h>

enum group_state { PRIVATE_GROUP, SHARED_GROUP, UNPROVEN_GROUP };
struct field { const char *data; size_t len; };
struct user { struct field name; uint32_t uid, gid; };
struct accounts { const char *keyed, *passwd, *group; };

static int fields(const char **line, struct field *out, size_t count) {
    const char *begin = *line, *end = strchr(begin, '\n');
    if (!end) end = begin + strlen(begin);
    *line = *end ? end + 1 : end;
    for (size_t i = 0; i < count; i++) {
        const char *next = memchr(begin, ':', (size_t)(end - begin));
        if (!next && i + 1 < count) return 0;
        if (next && i + 1 == count) return 0;
        if (!next) next = end;
        out[i] = (struct field){begin, (size_t)(next - begin)};
        begin = next < end ? next + 1 : end;
    }
    return out[0].len != 0;
}

static int equal(struct field a, struct field b) {
    return a.len == b.len && !memcmp(a.data, b.data, a.len);
}

static int id(struct field f, uint32_t *out) {
    if (!f.len) return 0;
    uint32_t n = 0;
    for (size_t i = 0; i < f.len; i++) {
        unsigned d = (unsigned char)f.data[i] - '0';
        if (d > 9 || n > (UINT32_MAX - 1 - d) / 10) return 0;
        n = n * 10 + d;
    }
    *out = n;
    return 1;
}

static int read_user(const char **line, struct user *user) {
    struct field f[7];
    if (!fields(line, f, 7) || !id(f[2], &user->uid) || !id(f[3], &user->gid)) return 0;
    user->name = f[0];
    return 1;
}

static int skip_comment(const char **line) {
    if (**line != '#' && **line != '\n') return 0;
    const char *end = strchr(*line, '\n');
    *line = end ? end + 1 : *line + strlen(*line);
    return 1;
}

static enum group_state prove_group(uint32_t uid, uint32_t gid, struct accounts db) {
    if (!db.keyed || !db.passwd || !db.group || uid == UINT32_MAX || gid == UINT32_MAX)
        return UNPROVEN_GROUP;
    struct user owner = {0}, row;
    for (const char *p = db.keyed; *p;) {
        if (skip_comment(&p)) continue;
        if (!read_user(&p, &row)) return UNPROVEN_GROUP;
        if (row.uid == uid && !owner.name.len) owner = row;
    }
    if (!owner.name.len) return UNPROVEN_GROUP;

    int observed = 0, shared = 0;
    for (const char *p = db.passwd; *p;) {
        if (skip_comment(&p)) continue;
        if (!read_user(&p, &row)) return UNPROVEN_GROUP;
        int same_name = equal(row.name, owner.name);
        if (row.uid == uid && same_name && row.gid == owner.gid) observed = 1;
        if ((row.gid == gid && row.uid != uid) || (same_name != (row.uid == uid))) shared = 1;
    }
    if (!observed) return UNPROVEN_GROUP;
    int found = 0;
    for (const char *p = db.group; *p;) {
        if (skip_comment(&p)) continue;
        struct field f[4];
        uint32_t group;
        if (!fields(&p, f, 4) || !id(f[2], &group)) return UNPROVEN_GROUP;
        if (group != gid) continue;
        if (f[2].len > 1 && f[2].data[0] == '0') return UNPROVEN_GROUP;
        found = 1;
        if (!equal(f[0], owner.name)) shared = 1;
        struct field members = f[3];
        while (members.len) {
            const char *comma = memchr(members.data, ',', members.len);
            size_t length = comma ? (size_t)(comma - members.data) : members.len;
            if (!equal((struct field){members.data, length}, owner.name)) shared = 1;
            if (!comma) break;
            if (length + 1 == members.len) shared = 1;
            members = (struct field){comma + 1, members.len - length - 1};
        }
    }
    if (owner.gid != gid) return SHARED_GROUP;
    return !found ? UNPROVEN_GROUP : shared ? SHARED_GROUP : PRIVATE_GROUP;
}

typedef enum group_state (*group_lookup)(uint32_t uid, uint32_t gid, void *context);

static uint32_t verdict(uint32_t mode, uint32_t gid, uint32_t owner, uint32_t caller,
                        group_lookup lookup, void *context) {
    if (mode & 0002) return LANDO_WRITE_WORLD;
    if (!(mode & 0020)) return LANDO_WRITE_PRIVATE;
    if (gid == UINT32_MAX) return LANDO_WRITE_UNPROVEN;
    enum group_state first = lookup(owner, gid, context);
    if (first == PRIVATE_GROUP) return LANDO_WRITE_PRIVATE;
    enum group_state second = owner == caller ? first : lookup(caller, gid, context);
    if (second == PRIVATE_GROUP) return LANDO_WRITE_PRIVATE;
    return first == SHARED_GROUP || second == SHARED_GROUP ? LANDO_WRITE_SHARED : LANDO_WRITE_UNPROVEN;
}

#ifdef LANDO_TEST_PRIVATE_WRITE
static enum group_state test_lookup(uint32_t uid, uint32_t gid, void *context) {
    return prove_group(uid, gid, *(const struct accounts *)context);
}

uint32_t lando_state_write_access_fixture_v1(uint32_t mode, uint32_t gid, uint32_t owner, uint32_t caller,
                                             const char *keyed, const char *passwd, const char *group) {
    struct accounts db = {keyed, passwd, group};
    return verdict(mode, gid, owner, caller, test_lookup, &db);
}
#endif

#if !defined(_WIN32)
#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <signal.h>
#include <spawn.h>
#include <stdio.h>
#include <stdlib.h>
#include <sys/stat.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

enum { MAX_LIST = 16 * 1024 * 1024 };
struct listing { char *text; size_t len, capacity; };

static int append(struct listing *list, const char *data, size_t len) {
    if (len > MAX_LIST - list->len || memchr(data, 0, len)) return 0;
    size_t end = list->len + len;
    if (end >= list->capacity) {
        size_t size = list->capacity ? list->capacity * 2 : 4096;
        if (size < end + 1) size = end + 1;
        char *next = realloc(list->text, size);
        if (!next) return 0;
        list->text = next;
        list->capacity = size;
    }
    memcpy(list->text + list->len, data, len);
    list->text[end] = 0;
    list->len = end;
    return 1;
}

static int64_t now_ms(void) {
    struct timespec stamp;
    return clock_gettime(CLOCK_MONOTONIC, &stamp) == 0
        ? (int64_t)stamp.tv_sec * 1000 + stamp.tv_nsec / 1000000 : -1;
}

static char *read_accounts(const char *path) {
    struct listing list = {0};
    int fd = open(path, O_RDONLY | O_CLOEXEC | O_NONBLOCK);
    if (fd < 0) return NULL;
    struct stat st;
    int ok = !fstat(fd, &st) && S_ISREG(st.st_mode);
    while (ok) {
        char data[4096];
        ssize_t amount = read(fd, data, sizeof(data));
        if (amount == 0) break;
        if (amount < 0 && errno == EINTR) continue;
        ok = amount > 0 && append(&list, data, (size_t)amount);
    }
    close(fd);
    if (ok) return list.text;
    free(list.text);
    return NULL;
}

static int account_pipe(int fds[2]) {
#if defined(__linux__)
    if (pipe2(fds, O_CLOEXEC)) return 0;
#else
    if (pipe(fds)) return 0;
#endif
    for (size_t i = 0; i < 2; i++) {
        /* Never place a child pipe endpoint over a closed stdio descriptor. */
        int copy = fcntl(fds[i], F_DUPFD_CLOEXEC, 3);
        if (copy < 0) { close(fds[0]); close(fds[1]); return 0; }
        close(fds[i]);
        fds[i] = copy;
    }
    if (fcntl(fds[0], F_SETFL, O_NONBLOCK) == 0) return 1;
    close(fds[0]);
    close(fds[1]);
    return 0;
}

static char *getent_list(const char *program, const char *db, char *key, int64_t end) {
    int fds[2];
    if (!account_pipe(fds)) return NULL;
    posix_spawn_file_actions_t actions;
    if (posix_spawn_file_actions_init(&actions)) { close(fds[0]); close(fds[1]); return NULL; }
    pid_t child = -1;
    char *const argv[] = {(char *)program, (char *)db, key, NULL};
    char *const env[] = {NULL};
    int launched = !posix_spawn_file_actions_addopen(&actions, 0, "/dev/null", O_RDONLY, 0) &&
        !posix_spawn_file_actions_addopen(&actions, 2, "/dev/null", O_WRONLY, 0) &&
        !posix_spawn_file_actions_adddup2(&actions, fds[1], 1) &&
        !posix_spawn(&child, program, &actions, NULL, argv, env);
    posix_spawn_file_actions_destroy(&actions);
    close(fds[1]);
    struct listing list = {0};
    int eof = 0, reaped = 0, success = 0, status;
    if (launched) {
        for (;;) {
            int64_t now = now_ms();
            if (now < 0 || now >= end) break;
            if (eof) {
                pid_t done = waitpid(child, &status, WNOHANG);
                if (done == child) {
                    reaped = 1;
                    success = WIFEXITED(status) && WEXITSTATUS(status) == 0;
                    break;
                }
                if (done < 0 && errno != EINTR) { reaped = errno == ECHILD; break; }
                poll(NULL, 0, (int)(end - now < 10 ? end - now : 10));
                continue;
            }
            struct pollfd ready = {.fd = fds[0], .events = POLLIN};
            int seen = poll(&ready, 1, (int)(end - now));
            if (seen < 0 && errno == EINTR) continue;
            if (seen <= 0) break;
            char data[4096];
            ssize_t amount = read(fds[0], data, sizeof(data));
            if (amount == 0) eof = 1;
            else if (amount > 0) { if (!append(&list, data, (size_t)amount)) break; }
            else if (errno != EAGAIN && errno != EINTR) break;
        }
    }
    close(fds[0]);
    if (launched && !reaped) {
        kill(child, SIGKILL);
        while (waitpid(child, &status, 0) < 0 && errno == EINTR) {}
    }
    if (success && list.len && list.text[list.len - 1] == '\n') return list.text;
    free(list.text);
    return NULL;
}

static enum group_state read_group_state(uint32_t uid, uint32_t gid) {
    if (uid == UINT32_MAX) return UNPROVEN_GROUP;
    const char *program = "/usr/bin/getent";
    struct stat st;
    if (lstat(program, &st) && errno == ENOENT) {
        program = "/bin/getent";
        if (lstat(program, &st) && errno == ENOENT) program = NULL;
    }
    char *keyed = NULL, *passwd = NULL, *group = NULL;
    if (!program) {
        passwd = read_accounts("/etc/passwd");
        group = read_accounts("/etc/group");
    } else {
        int64_t start = now_ms();
        if (start >= 0) {
            char key[16];
            snprintf(key, sizeof(key), "%lu", (unsigned long)uid);
            keyed = getent_list(program, "passwd", key, start + 1000);
            if (keyed) {
                int64_t now = now_ms();
                if (now >= 0 && now < start + 2000)
                    group = getent_list(program, "group", NULL, now + (start + 2000 - now) / 2);
                if (group) passwd = getent_list(program, "passwd", NULL, start + 2000);
            }
        }
    }
    enum group_state result = prove_group(uid, gid, (struct accounts){program ? keyed : passwd, passwd, group});
    free(keyed);
    free(passwd);
    free(group);
    return result;
}

static enum group_state host_lookup(uint32_t uid, uint32_t gid, void *context) {
    (void)context;
    struct proof { uint32_t uid, gid; int64_t at; enum group_state state; };
    static _Thread_local struct proof proofs[8];
    static _Thread_local size_t next;
    int64_t now = now_ms();
    if (now < 0) return UNPROVEN_GROUP;
    for (size_t i = 0; i < sizeof(proofs) / sizeof(*proofs); i++) {
        struct proof p = proofs[i];
        if (p.at && p.uid == uid && p.gid == gid && now - p.at < 60000) return p.state;
    }
    enum group_state state = read_group_state(uid, gid);
    proofs[next] = (struct proof){uid, gid, now, state};
    next = (next + 1) % (sizeof(proofs) / sizeof(*proofs));
    return state;
}
#else
static enum group_state host_lookup(uint32_t uid, uint32_t gid, void *context) {
    (void)uid; (void)gid; (void)context;
    return UNPROVEN_GROUP;
}
#endif

uint32_t lando_state_write_access_v1(uint32_t mode, uint32_t gid, uint32_t owner, uint32_t caller) {
#if defined(_WIN32)
    /* Modes are made up there. lando_state_path_access_v1 reads the access list instead. */
    mode |= 0020;
#endif
    return verdict(mode, gid, owner, caller, host_lookup, NULL);
}
