// One process per synthetic request. The harness generates the binding
// table from open handles to its own disposable directories.
#include "absent.h"
#include "bindings.h"

static AbsentScan *scan;

uint64_t probe_begin(const uint8_t *d, size_t nd, const uint8_t *c, size_t nc,
                     const uint8_t *u, size_t nu, const uint8_t *p, size_t np) {
    const RootClaim claims[] = {{d, nd}, {c, nc}, {u, nu}, {p, np}};
    if (scan) return 0;
    scan = installation_begin(anchors, claims);
    return scan ? capture_id : 0;
}

uint64_t probe_finish(void) {
    int ok = installation_finish(scan);
    scan = NULL;
    return ok;
}
