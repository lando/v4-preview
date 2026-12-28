// Call once at process startup, before threads or environment mutation.
// POSIX environ is a borrowed array of NUL-terminated key=value strings.
#include <stddef.h>
#include <stdint.h>

#if defined(__APPLE__)
#include <crt_externs.h>
#elif defined(__linux__)
extern char **environ;
#endif

// Zero means unavailable. A successful buffer contains newline-separated
// names with a final newline. Only read bytes through the first '='.
// Use volatile byte loads to constrain compiler widening.
static uint64_t copy_names(char *const *entries, uint8_t *out, size_t capacity) {
    if (!entries || !out) return 0;
    size_t used = 0;
    for (; *entries; ++entries) {
        const volatile unsigned char *p = (const volatile unsigned char *)*entries;
        const size_t start = used;
        for (;;) {
            const unsigned char c = *p++;
            if (used == capacity || c < 32 || c == 127) return 0;
            if (c == '=') {
                if (start == used) return 0;
                out[used++] = '\n';
                break;
            }
            out[used++] = c;
        }
    }
    return used;
}

uint64_t lando_environment_names_v1(uint8_t *out, size_t capacity) {
#if defined(__APPLE__)
    char ***slot = _NSGetEnviron();
    return copy_names(slot ? *slot : NULL, out, capacity);
#elif defined(__linux__)
    return copy_names(environ, out, capacity);
#else
    // No portable byte-string environ contract on Windows or Wasm.
    return copy_names(NULL, out, capacity);
#endif
}
