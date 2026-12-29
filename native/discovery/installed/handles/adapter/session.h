#ifndef LANDO_SESSION_H
#define LANDO_SESSION_H
#include "observe.h"

// Trusted host only. Borrow all four immutable bindings on this thread
// through close. Never overlap requests. Close on every early exit.
int lando_offer(const LandoAnchor roots[3], const LandoAnchor *app);
uint64_t lando_close(void);

// Blood FFI. Match expected names before allowing either traversal.
uint64_t lando_match(const uint8_t *, size_t, const uint8_t *, size_t, const uint8_t *, size_t);
uint64_t lando_document(uint64_t, const uint8_t *, size_t, uint8_t *, size_t);
uint64_t lando_next(void);
#endif
