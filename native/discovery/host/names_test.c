// Synthetic byte boundary tests. No process environment is passed to the reader.
#include <assert.h>
#include <string.h>
#include "names.c"

int main(void) {
    uint8_t out[16] = {0};
    // Deliberately end the object at '='. Sanitizers catch a value read.
    char prefix[] = {'A', '='};
    char *items[] = {prefix, "B=ignored=also\nignored", NULL};
    assert(copy_names(items, out, sizeof out) == 4);
    assert(!memcmp(out, "A\nB\n", 4));
    for (size_t i = 4; i < sizeof out; ++i) assert(out[i] == 0);
    assert(copy_names(items, out, 4) == 4);
    assert(copy_names(items, out, 3) == 0);
    assert(copy_names(NULL, out, sizeof out) == 0);
    char *empty[] = {NULL};
    assert(copy_names(empty, out, sizeof out) == 0);
    char *invalid[] = {"=x", "UNTERMINATED", "X\nY=bad", "A\tB=", "C\177=", NULL};
    for (size_t i = 0; invalid[i]; ++i) {
        items[1] = invalid[i];
        assert(copy_names(items, out, sizeof out) == 0);
    }
}
