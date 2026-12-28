// Synthetic Windows design only. The caller owns a complete, immutable,
// null-terminated pointer table of UTF-16 entries. No OS or CRT lookup.
// Accept a conservative ASCII key subset, canonicalized for case-insensitive
// override checks. The consumer must reject duplicate canonical names.
#include <assert.h>
#include <stddef.h>
#include <stdint.h>
#include <string.h>

static size_t names(const uint16_t *const *table, char *out, size_t cap) {
    if (!table || !out) return 0;
    size_t used = 0;
    for (; *table; ++table) {
        const volatile uint16_t *p = *table;
        const size_t start = used;
        for (;;) {
            uint16_t c = *p++;
            if (used == cap || c < 32 || c > 126) return 0;
            if (c == '=') {
                // Includes drive-current-directory pseudo-entries (=C:=...).
                if (start == used) return 0;
                out[used++] = '\n';
                break;
            }
            if (c >= 'a' && c <= 'z') c -= 'a' - 'A';
            out[used++] = (char)c;
        }
    }
    return used;
}

int main(void) {
    // No storage past '='. A sanitizer detects reading even one value unit.
    const uint16_t prefix[] = {'l','A','n','D','o','_','x','='};
    const uint16_t another[] = {'B','=',0xD800,'=',0};
    const uint16_t hidden[] = {'=','C',':','=',0};
    const uint16_t malformed[] = {'C',0};
    const uint16_t unicode[] = {'C',0x100,'='};
    const uint16_t *entries[] = {prefix, another, NULL};
    char out[12] = {0};
    assert(names(entries, out, 10) == 10);
    assert(!memcmp(out, "LANDO_X\nB\n", 10) && out[10] == 0);
    assert(names(entries, out, 9) == 0);
    entries[1] = hidden;
    assert(names(entries, out, sizeof out) == 0);
    entries[1] = malformed;
    assert(names(entries, out, sizeof out) == 0);
    entries[1] = unicode;
    assert(names(entries, out, sizeof out) == 0);
    assert(names(NULL, out, sizeof out) == 0);
}
