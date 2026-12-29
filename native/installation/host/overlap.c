// Test peer. Pause only between the two metadata observations.
#include "absent.h"
#include "bindings.h"
#include <stdio.h>
#include <string.h>

int main(int argc, char **argv) {
    if (argc != 5) return 4;
    RootClaim claims[4];
    for (unsigned i = 0; i < 4; i++) {
        claims[i].data = (const uint8_t *)argv[i+1];
        claims[i].length = strlen(argv[i+1]);
    }
    AbsentScan *scan = installation_begin(anchors, claims);
    if (!scan) return 3;
    puts("ready");
    fflush(stdout);
    if (getchar() != 'x') return 4;
    return installation_finish(scan) ? 0 : 3;
}
