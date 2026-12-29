// Read-only test peer. The Python fixture mutates its own tree while a
// scan waits at a barrier. No path supplied here is opened for writing.
#define _GNU_SOURCE
#include "observe.h"
#include <assert.h>
#include <fcntl.h>
#include <stdio.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>

int main(int argc, char **argv) {
    assert(argc == 5);
    LandoAnchor a[3];
    for (int i = 0; i < 3; i++) {
        int fd = open(argv[i+2], O_PATH | O_DIRECTORY | O_NOFOLLOW);
        struct stat st;
        assert(fd >= 0 && !fstat(fd, &st));
        a[i] = (LandoAnchor){fd, argv[i+2], st.st_dev, st.st_ino};
    }
    uint8_t data[32768];
    size_t n;
#ifdef LANDO_NO_HANDLES
    assert(!lando_begin(a));
    assert(lando_read(NULL, 0, NULL, 0, data, sizeof(data), &n) == LANDO_UNKNOWN);
    assert(!lando_finish(NULL));
    puts("Unsupported backend refused");
#else
    a[1].inode++;
    assert(!lando_begin(a));
    a[1].inode--;
    LandoAnchor duplicate[] = {a[0], a[0], a[2]};
    assert(!lando_begin(duplicate));
    assert(!lando_finish(lando_begin(a)));
    LandoScan *s = lando_begin(a);
    assert(s);
    assert(lando_read(s, 0, NULL, 0, data, sizeof(data), &n) == LANDO_ABSENT && !n);
    assert(lando_read(s, 1, NULL, 0, data, sizeof(data), &n) == LANDO_ABSENT && !n);
    assert(lando_read(s, 2, NULL, 0, data, sizeof(data), &n) == LANDO_COMPLETE && n);
    const char *name = !strcmp(argv[1], "escape") ? "@x/../other" : "@example-fx";
    size_t cap = !strcmp(argv[1], "short") ? 1 : sizeof(data);
    LandoState result = lando_read(s, 2, (const uint8_t *)name, strlen(name), data, cap, &n);
    if (cap == 1 || strchr(name, '/')) {
        assert(result == LANDO_UNKNOWN && !n && !lando_finish(s));
    } else {
        assert(result == LANDO_COMPLETE && n);
        assert(lando_stable(s));
        puts("observed");
        fflush(stdout);
        assert(getchar() == '!');
        if (!strcmp(argv[1], "between scans")) {
            LandoScan *second = lando_begin(a);
            assert(second);
            uint8_t other[32768];
            size_t used;
            for (unsigned i = 0; i < 3; i++)
                assert(lando_read(second, i, NULL, 0, other, sizeof(other), &used) ==
                       (i == 2 ? LANDO_COMPLETE : LANDO_ABSENT));
            assert(lando_read(second, 2, (const uint8_t *)name, strlen(name), other,
                              sizeof(other), &used) == LANDO_COMPLETE);
            assert(n == used && !memcmp(data, other, n) && lando_finish(second));
        }
        assert(lando_finish(s) == !strcmp(argv[1], "stable"));
    }
#endif
    for (int i = 0; i < 3; i++) close(a[i].fd);
    return 0;
}
