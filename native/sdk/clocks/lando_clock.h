#ifndef LANDO_CLOCK_H
#define LANDO_CLOCK_H

// Test fixture. Start and poll on the same thread. Only RUNNING permits work.
// POSIX consumers must enable clock_gettime before including system headers.
#include <stddef.h>
#include <stdint.h>

enum lando_clock_status { LANDO_CLOCK_ERROR = -1, LANDO_CLOCK_RUNNING = 0, LANDO_CLOCK_EXPIRED = 1 };

typedef struct {
    uint64_t cpu, wall;
} lando_clock_sample;

typedef struct {
    lando_clock_sample start, last, limit;
    enum lando_clock_status status;
} lando_clock;

#if defined(_WIN32)
#include <windows.h>

static inline uint64_t lando_file_ticks(FILETIME t) {
    return ((uint64_t)t.dwHighDateTime << 32) | t.dwLowDateTime;
}

static inline int lando_clock_limits(lando_clock_sample *limit) {
    LARGE_INTEGER hz;
    if (!QueryPerformanceFrequency(&hz) || hz.QuadPart <= 0) return 0;
    limit->cpu = 200000; // 20 ms in 100 ns FILETIME ticks
    limit->wall = ((uint64_t)hz.QuadPart + 3) / 4; // 250 ms in QPC ticks, rounded up
    return 1;
}

static inline int lando_clock_read(lando_clock_sample *out) {
    FILETIME created, exited, kernel, user;
    LARGE_INTEGER wall;
    if (!GetThreadTimes(GetCurrentThread(), &created, &exited, &kernel, &user) ||
        !QueryPerformanceCounter(&wall) || wall.QuadPart < 0) return 0;
    uint64_t k = lando_file_ticks(kernel), u = lando_file_ticks(user);
    if (UINT64_MAX - k < u) return 0;
    out->cpu = k + u;
    out->wall = (uint64_t)wall.QuadPart;
    return 1;
}
#elif defined(__linux__) || defined(__APPLE__)
#include <time.h>

static inline int lando_clock_limits(lando_clock_sample *limit) {
    limit->cpu = 20000000;
    limit->wall = 250000000;
    return 1;
}

static inline int lando_clock_ns(clockid_t id, uint64_t *ns) {
    struct timespec t;
    if (clock_gettime(id, &t) != 0 || t.tv_sec < 0 || t.tv_nsec < 0 ||
        t.tv_nsec >= 1000000000L) return 0;
    uint64_t fraction = (uint64_t)t.tv_nsec;
    if ((uint64_t)t.tv_sec > (UINT64_MAX - fraction) / 1000000000) return 0;
    *ns = (uint64_t)t.tv_sec * 1000000000 + fraction;
    return 1;
}

static inline int lando_clock_read(lando_clock_sample *out) {
    return lando_clock_ns(CLOCK_THREAD_CPUTIME_ID, &out->cpu) &&
           lando_clock_ns(CLOCK_MONOTONIC, &out->wall);
}
#else
#error "Unsupported clock platform"
#endif

static inline enum lando_clock_status lando_clock_start(lando_clock *b) {
    if (!b) return LANDO_CLOCK_ERROR;
    b->status = LANDO_CLOCK_ERROR;
    if (lando_clock_limits(&b->limit) && lando_clock_read(&b->start)) {
        b->last = b->start;
        b->status = LANDO_CLOCK_RUNNING;
    }
    return b->status;
}

// NULL represents a failed sample. Regressions and both terminal states latch.
static inline enum lando_clock_status lando_clock_observe(lando_clock *b,
                                                          const lando_clock_sample *now) {
    if (!b) return LANDO_CLOCK_ERROR;
    if (b->status != LANDO_CLOCK_RUNNING) return b->status;
    if (!now || !b->limit.cpu || !b->limit.wall ||
        now->cpu < b->last.cpu || now->wall < b->last.wall) {
        b->status = LANDO_CLOCK_ERROR;
    } else if (now->cpu - b->start.cpu >= b->limit.cpu ||
               now->wall - b->start.wall >= b->limit.wall) {
        b->status = LANDO_CLOCK_EXPIRED;
    } else {
        b->last = *now;
    }
    return b->status;
}

static inline enum lando_clock_status lando_clock_poll(lando_clock *b) {
    lando_clock_sample now;
    if (!b) return LANDO_CLOCK_ERROR;
    if (b->status != LANDO_CLOCK_RUNNING) return b->status;
    return lando_clock_observe(b, lando_clock_read(&now) ? &now : NULL);
}
#endif
