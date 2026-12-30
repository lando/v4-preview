// Test implementation of the provider ABI. Neither argument is a pipe name.
#include "framing.h"
#include <stdint.h>
#include <stdio.h>
#include <string.h>

#define ID "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
#define LABELS "{\"dev.lando.app\":\"demo\",\"dev.lando.service\":\"web\"}"
#define LIST "/containers/json?all=true&filters=%7B%22label%22%3A%5B%22dev.lando.app%3Ddemo%22%5D%7D"
#define INFO "{\"ServerVersion\":\"28.1.0\"}"
#define OK "HTTP/1.1 200 OK\r\n"
#define VERSION OK "Content-Length: 26\r\n\r\n" INFO
#define CLIENT_ERROR "HTTP/1.1 400 Bad Request\r\nMin-API-Version: 1.44\r\n"
#define MESSAGE "\r\nclient version 1.43 is too old"

struct specimen { const char *name, *target, *reply; int mode; };
static const struct specimen cases[] = {
    {"info", "/v1.43/info", VERSION, 0},
    {"retry", "/v1.43/info", "HTTP/1.1 103 Early Hints\r\nMin-API-Version: 1.50\r\n\r\n"
        CLIENT_ERROR "Api-Version: 1.45\r\n" MESSAGE, 0},
    {"retry", "/v1.44/info", VERSION, 0},
    {"duplicate", "/v1.43/info", CLIENT_ERROR "Min-API-Version: 1.44\r\n" MESSAGE, 0},
    {"chunked", "/v1.43/info", OK "Transfer-Encoding: chunked\r\n\r\n1a\r\n" INFO "\r\n0\r\n\r\n", 0},
    {"eof", "/v1.43/info", OK "Connection: close\r\n\r\n" INFO, 0},
    {"truncated", "/v1.43/info", OK "Content-Length: 27\r\n\r\n" INFO, 0},
    {"surplus", "/v1.43/info", VERSION "!", 0},
    {"oversize", "/v1.43/info", OK "Content-Length: 4194305\r\n\r\n", 0},
    {"denied", "/v1.43/info", "HTTP/1.1 403 Forbidden\r\n\r\nPRIVATE", 0},
    {"malformed", "/v1.43/info", OK "\r\nnot JSON", 0},
    {"list", "/v1.43" LIST, OK "\r\n[{\"Id\":\"" ID "\",\"Labels\":" LABELS "}]", 0},
    {"inspect", "/v1.43/containers/" ID "/json", OK "\r\n{\"Id\":\"" ID "\",\"Config\":{"
        "\"Env\":[\"PRIVATE\"],\"Labels\":" LABELS "},\"State\":{\"Running\":true}}", 0},
    {"pre", "/v1.43/info", VERSION, 1},
    {"cancel", "/v1.43/info", VERSION, 2},
    {"timeout", "/v1.43/info", VERSION, 3},
    {"invalid-cancel", "/v1.43/info", VERSION, 4},
};

#ifdef _WIN32
int pipe_exchange(const char *, const char *, int, struct frame *);
#else
// Host-side parser/ABI proof only. No I/O, clocks or cancellation mechanisms.
static int pipe_exchange(const char *request, const char *reply, int mode, struct frame *f) {
    (void)request;
    if (mode) return mode == 2 ? 1 : mode;
    while (*reply) {
        int result = frame_feed(f, reply++, 1);
        if (result != -1) return result >= 200 && *reply ? 0 : result;
    }
    return frame_feed(f, "", 0);
}
#endif

static int matches(const uint8_t *data, size_t n, const char *expected) {
    return n == strlen(expected) && !memcmp(data, expected, n);
}

uint64_t lando_provider_get_v2(const uint8_t *selector, size_t n,
    const uint8_t *target, size_t len, int32_t cancel,
    uint8_t *out, size_t cap, uint64_t *sizes, size_t slots,
    uint8_t *low, size_t low_cap, uint8_t *high, size_t high_cap) {
    if (slots != 3) return 0;
    sizes[0] = sizes[1] = sizes[2] = 0;
    if (cancel != -1) return 4;
    if (!n || n > 32 || !len || len >= 8192 - strlen("http://localhost")) return 5;
    if (matches(selector, n, "inspect") && matches(target, len, "/v1.43" LIST)) {
        selector = (const uint8_t *)"list";
        n = 4;
    }
    for (size_t i = 0; i < sizeof cases / sizeof *cases; ++i) {
        const struct specimen *s = &cases[i];
        if (!matches(selector, n, s->name) || !matches(target, len, s->target)) continue;
        char request[512];
        int written = snprintf(request, sizeof request, "GET %s HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n", s->target);
        if (written < 0 || (size_t)written >= sizeof request) return 5;
        struct frame f;
        frame_init(&f, out, cap);
        int status = pipe_exchange(request, s->reply, s->mode, &f);
        if (status < 0 || status > 599 || f.used > cap) return 0;
        if (status < 200) return status;
        if (status == 400) {
            size_t a = strlen(f.low), b = strlen(f.high);
            if (a > low_cap || b > high_cap) return 0;
            memcpy(low, f.low, a);
            memcpy(high, f.high, b);
            sizes[1] = a;
            sizes[2] = b;
        }
        sizes[0] = f.used;
        return status;
    }
    return 5;
}

// The synthetic pipe fixture supports only its original per-attempt contract.
uint64_t lando_provider_monotonic_ms(void) { return 0; }

uint64_t lando_provider_checkpoint(uint64_t deadline, int32_t cancel) {
    (void)deadline; (void)cancel;
    return 5;
}

uint64_t lando_provider_get_until(const uint8_t *path, size_t plen,
                                  const uint8_t *target, size_t tlen, int32_t cancel, uint64_t deadline,
                                  uint8_t *out, size_t capacity, uint64_t *length, size_t slots,
                                  uint8_t *minimum, size_t min_capacity, uint8_t *maximum, size_t max_capacity) {
    (void)path; (void)plen; (void)target; (void)tlen; (void)cancel; (void)deadline;
    (void)out; (void)capacity; (void)length; (void)slots;
    (void)minimum; (void)min_capacity; (void)maximum; (void)max_capacity;
    return 5;
}
