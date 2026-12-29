// Single-request test binding. The host supplies validated inherited fds.
// This glue and the generated fixture header are never part of the reader.
#include "observe.h"
#include "fixture.h"

static LandoScan *active, *first;

uint64_t fixture_read(uint64_t scope, const uint8_t *name, size_t len,
                      uint8_t *out, size_t cap) {
    if (scope >= 3) return 0;
    if (!active) active = lando_begin(anchors);
    size_t n;
    switch (lando_read(active, scope, name, len, out, cap, &n)) {
        case LANDO_COMPLETE: return n + 2;
        case LANDO_ABSENT: return 1;
        default: return 0;
    }
}

uint64_t fixture_finish(uint64_t parsed) {
    if (parsed && !first && lando_stable(active)) {
        first = active;
        active = NULL;
        return 1;
    }
    int current_ok = lando_finish(active);
    int first_ok = lando_finish(first);
    active = first = NULL;
    return parsed && current_ok && first_ok;
}
