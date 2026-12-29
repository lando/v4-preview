#define _GNU_SOURCE
#include "observe.h"
#include <stdlib.h>

#include "pinned.h"

#ifdef LANDO_HANDLES
typedef struct {
    char path[128];
    unsigned scope;
    LandoState state;
    struct stat file, parent;
} Receipt;

struct LandoScan {
    LandoAnchor roots[3];
    struct stat pins[3], app_pin;
    LandoAnchor app;
    Receipt rows[99];
    size_t count, bytes, packages[3];
    LandoState registry[3];
    int failed;
};

static int bound(const LandoAnchor *a, struct stat *info) {
    if (a->fd < 0 || !a->canonical || a->canonical[0] != '/') return 0;
    size_t len = strnlen(a->canonical, 505);
    if (len > 504 || a->canonical[len-1] == '/' || strstr(a->canonical, "//") ||
        strstr(a->canonical, "/./") || strstr(a->canonical, "/../") ||
        !strcmp(strrchr(a->canonical, '/'), "/.") || !strcmp(strrchr(a->canonical, '/'), "/..")) return 0;
    for (size_t j = 0; j < len; j++) {
        unsigned char c = a->canonical[j];
        if (c < 32 || c > 126 || c == '\\') return 0;
    }
    if (fstat(a->fd, info) || !S_ISDIR(info->st_mode) || info->st_dev != a->device ||
        info->st_ino != a->inode || info->st_uid != geteuid() || (info->st_mode & 022)) return 0;
    int fd = lando_pin(AT_FDCWD, a->canonical);
    if (fd < 0) return 0;
    struct stat actual;
    int ok = !fstat(fd, &actual) && lando_equal(info, &actual);
    close(fd);
    return ok;
}

LandoScan *lando_begin(const LandoAnchor roots[3]) {
    if (!roots) return NULL;
    LandoScan *s = calloc(1, sizeof(*s));
    if (!s) return NULL;
    for (unsigned i = 0; i < 3; i++) {
        if (!bound(&roots[i], &s->pins[i])) goto fail;
        for (unsigned j = 0; j < i; j++)
            if (roots[i].device == roots[j].device && roots[i].inode == roots[j].inode) goto fail;
        s->roots[i] = roots[i];
    }
    return s;
fail:
    free(s);
    return NULL;
}

LandoScan *lando_begin_app(const LandoAnchor roots[3], const LandoAnchor *app) {
    if (!app) return NULL;
    LandoScan *s = lando_begin(roots);
    if (!s) return NULL;
    if (!bound(app, &s->app_pin)) goto fail;
    size_t n = strlen(app->canonical);
    if (strncmp(roots[2].canonical, app->canonical, n) ||
        strcmp(roots[2].canonical + n, "/.lando")) goto fail;
    for (unsigned i = 0; i < 3; i++)
        if (app->device == roots[i].device && app->inode == roots[i].inode) goto fail;
    s->app = *app;
    return s;
fail:
    free(s);
    return NULL;
}

static LandoState inspect(int anchor, Receipt *row, uint8_t *out, size_t limit) {
    char parent[128];
    strcpy(parent, row->path);
    char *leaf = strrchr(parent, '/');
    *leaf++ = 0;
    int dir = lando_pin(anchor, parent);
    if (dir < 0) return errno == ENOENT ? LANDO_ABSENT : LANDO_UNKNOWN;
    int file = -1;
    LandoState state = LANDO_UNKNOWN;
    struct stat after;
    if (fstat(dir, &row->parent) || !S_ISDIR(row->parent.st_mode) ||
        row->parent.st_uid != geteuid() || (row->parent.st_mode & 022)) goto done;
    file = lando_pin(dir, leaf);
    if (file < 0) {
        if (errno == ENOENT) state = LANDO_ABSENT;
    } else if (!fstat(file, &row->file) && S_ISREG(row->file.st_mode) && row->file.st_nlink == 1 &&
               row->file.st_uid == geteuid() && !(row->file.st_mode & 022) &&
               row->file.st_size > 0 && (uint64_t)row->file.st_size <= limit &&
               (!out || lando_read_pin(file, out, row->file.st_size, &row->file))) {
        state = LANDO_COMPLETE;
    }
    if (fstat(dir, &after) || !lando_equal(&after, &row->parent)) state = LANDO_UNKNOWN;
done:
    if (file >= 0) close(file);
    close(dir);
    return state;
}

LandoState lando_read(LandoScan *s, unsigned scope, const uint8_t *name, size_t len,
                      uint8_t *out, size_t capacity, size_t *used) {
    if (used) *used = 0;
    if (!s || s->failed) return LANDO_UNKNOWN;
    s->failed = 1;
    if (!used || !out || scope >= 3 || s->count >= 99) return LANDO_UNKNOWN;
    Receipt *r = &s->rows[s->count];
    r->scope = scope;
    if (len) {
        if (!name || len > 96 || len < 4 || name[0] != '@' ||
            s->registry[scope] != LANDO_COMPLETE || ++s->packages[scope] > 32) return LANDO_UNKNOWN;
        for (size_t j = 1; j < len; j++) {
            uint8_t c = name[j];
            if (!(c >= 'a' && c <= 'z') && !(c >= '0' && c <= '9') && c != '-') return LANDO_UNKNOWN;
        }
        snprintf(r->path, sizeof(r->path), "plugins/%.*s/package.json", (int)len, (const char *)name);
    } else strcpy(r->path, "plugins/registry.json");
    for (size_t i = 0; i < s->count; i++)
        if (s->rows[i].scope == scope && !strcmp(r->path, s->rows[i].path)) return LANDO_UNKNOWN;
    size_t limit = len ? 16384 : 32768;
    if (limit > capacity) limit = capacity;
    if (limit > 262144 - s->bytes) limit = 262144 - s->bytes;
    r->state = inspect(s->roots[scope].fd, r, out, limit);
    if (r->state == LANDO_UNKNOWN || (len && r->state != LANDO_COMPLETE)) return LANDO_UNKNOWN;
    if (!len) s->registry[scope] = r->state;
    *used = r->file.st_size;
    s->bytes += *used;
    s->count++;
    s->failed = 0;
    return r->state;
}

int lando_stable(const LandoScan *s) {
    if (!s) return 0;
    int ok = !s->failed;
    for (size_t i = 0; ok && i < s->count; i++) {
        const Receipt *r = &s->rows[i];
        Receipt current = {0};
        strcpy(current.path, r->path);
        ok = inspect(s->roots[r->scope].fd, &current, NULL, 32768) == r->state &&
             lando_equal(&current.parent, &r->parent) && lando_equal(&current.file, &r->file);
    }
    for (unsigned i = 0; ok && i < 3; i++) {
        struct stat actual;
        ok = s->registry[i] && bound(&s->roots[i], &actual) && lando_equal(&s->pins[i], &actual);
    }
    if (ok && s->app.canonical) {
        struct stat actual;
        ok = bound(&s->app, &actual) && lando_equal(&actual, &s->app_pin);
    }
    return ok;
}
#endif

#ifndef LANDO_HANDLES
LandoScan *lando_begin_app(const LandoAnchor roots[3], const LandoAnchor *app) {
    (void)roots; (void)app; return NULL;
}
LandoScan *lando_begin(const LandoAnchor roots[3]) { (void)roots; return NULL; }
LandoState lando_read(LandoScan *s, unsigned scope, const uint8_t *name, size_t len,
                      uint8_t *out, size_t capacity, size_t *used) {
    (void)s; (void)scope; (void)name; (void)len; (void)out; (void)capacity;
    if (used) *used = 0;
    return LANDO_UNKNOWN;
}
int lando_stable(const LandoScan *s) { (void)s; return 0; }
#endif

void lando_discard(LandoScan *s) { free(s); }

int lando_finish(LandoScan *s) {
    int ok = lando_stable(s);
    lando_discard(s);
    return ok;
}
