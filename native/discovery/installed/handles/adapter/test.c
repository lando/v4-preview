#include "session.h"
#include "fixture.h"
#include <stdio.h>

// The fixture can pause after SDK selection, immediately before the final
// identity check. Only the parent test process mutates its private files.
static int pause_before_close;

uint64_t test_offer(uint64_t index) {
    size_t count = sizeof(bindings)/sizeof(bindings[0]);
    if (index >= 2 * count) return 0;
    pause_before_close = index >= count;
    const LandoAnchor *group = bindings[index % count];
    return lando_offer(group, &group[3]);
}

uint64_t test_close(void) {
    if (pause_before_close) {
        fputs("selected\n", stderr);
        fflush(stderr);
        if (getchar() != '!') {
            lando_close();
            return 0;
        }
    }
    return lando_close();
}
