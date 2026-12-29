#ifndef LANDO_OBSERVE_H
#define LANDO_OBSERVE_H
#include <stddef.h>
#include <stdint.h>

// Borrowed, immutable until finish or discard. Each directory is the
// validated parent of plugins, in system, user, app order.
typedef struct {
    int fd;
    const char *canonical;
    uint64_t device, inode;
} LandoAnchor;

typedef struct LandoScan LandoScan;
typedef enum { LANDO_UNKNOWN, LANDO_ABSENT, LANDO_COMPLETE } LandoState;

LandoScan *lando_begin(const LandoAnchor roots[3]);
LandoScan *lando_begin_app(const LandoAnchor roots[3], const LandoAnchor *app);
// Read one registry per scope, then its validated package directory names.
// The caller must consume the whole registry. All bytes are provisional.
LandoState lando_read(LandoScan *, unsigned scope, const uint8_t *directory,
                      size_t length, uint8_t *out, size_t capacity, size_t *used);
// Recheck the recorded observations without releasing them.
int lando_stable(const LandoScan *);
// Both terminal operations consume the scan. Never reuse its pointer.
int lando_finish(LandoScan *);
void lando_discard(LandoScan *);
#endif
