#include "session.h"
#include <string.h>

typedef struct {
    const LandoAnchor *roots, *app;
    LandoScan *first, *second;
    int matched;
} Session;

static _Thread_local Session session;

static uint64_t clear_session(void) {
    lando_discard(session.first);
    lando_discard(session.second);
    session = (Session){0};
    return 0;
}

int lando_offer(const LandoAnchor roots[3], const LandoAnchor *app) {
    if (session.first) return clear_session();
    session.first = lando_begin_app(roots, app);
    if (!session.first) return 0;
    session.roots = roots;
    session.app = app;
    return 1;
}

static int matches(const char *path, const uint8_t *bytes, size_t n) {
    return bytes && n == strlen(path) && !memcmp(path, bytes, n);
}

uint64_t lando_match(const uint8_t *system, size_t ns, const uint8_t *user, size_t nu,
                     const uint8_t *app, size_t na) {
    if (!session.first || session.matched ||
        !matches(session.roots[0].canonical, system, ns) ||
        !matches(session.roots[1].canonical, user, nu) ||
        !matches(session.app->canonical, app, na)) return clear_session();
    session.matched = 1;
    return 1;
}

uint64_t lando_document(uint64_t scope, const uint8_t *name, size_t len,
                        uint8_t *out, size_t capacity) {
    if (!session.matched || scope >= 3) return clear_session();
    LandoScan *scan = session.second ? session.second : session.first;
    size_t n;
    switch (lando_read(scan, scope, name, len, out, capacity, &n)) {
        case LANDO_COMPLETE: return n + 2;
        case LANDO_ABSENT: return 1;
        default: return clear_session();
    }
}

uint64_t lando_next(void) {
    if (!session.matched || session.second || !lando_stable(session.first)) return clear_session();
    session.second = lando_begin_app(session.roots, session.app);
    return session.second ? 1 : clear_session();
}

uint64_t lando_close(void) {
    int stable = session.second && lando_stable(session.second) && lando_stable(session.first);
    clear_session();
    return stable;
}
