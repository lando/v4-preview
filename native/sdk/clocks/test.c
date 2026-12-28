#ifndef _WIN32
#define _POSIX_C_SOURCE 200809L
#endif
#include "lando_clock.h"
#include <assert.h>
#include <errno.h>
#include <stdio.h>

#ifdef NDEBUG
#error "Clock checks require assertions"
#endif

static void boundaries(void) {
    lando_clock b = {0};
    assert(lando_clock_poll(&b) == LANDO_CLOCK_ERROR);
    assert(lando_clock_start(NULL) == LANDO_CLOCK_ERROR);
    assert(lando_clock_poll(NULL) == LANDO_CLOCK_ERROR);
    for (int cpu = 0; cpu <= 1; ++cpu) {
        assert(lando_clock_start(&b) == LANDO_CLOCK_RUNNING);
        lando_clock_sample now = b.start;
        uint64_t *counter = cpu ? &now.cpu : &now.wall;
        *counter += (cpu ? b.limit.cpu : b.limit.wall) - 1;
        assert(lando_clock_observe(&b, &now) == LANDO_CLOCK_RUNNING);
        ++*counter;
        assert(lando_clock_observe(&b, &now) == LANDO_CLOCK_EXPIRED);
        assert(lando_clock_poll(&b) == LANDO_CLOCK_EXPIRED);
        assert(lando_clock_start(&b) == LANDO_CLOCK_RUNNING);
        now = b.start;
        ++*counter;
        assert(lando_clock_observe(&b, &now) == LANDO_CLOCK_RUNNING);
        --*counter;
        assert(lando_clock_observe(&b, &now) == LANDO_CLOCK_ERROR);
        assert(lando_clock_poll(&b) == LANDO_CLOCK_ERROR);
    }
    assert(lando_clock_start(&b) == LANDO_CLOCK_RUNNING);
    assert(lando_clock_observe(&b, NULL) == LANDO_CLOCK_ERROR);
    assert(lando_clock_poll(&b) == LANDO_CLOCK_ERROR);
}

int main(void) {
    boundaries();
    lando_clock b;
    assert(lando_clock_start(&b) == LANDO_CLOCK_RUNNING);
#ifdef _WIN32
    LARGE_INTEGER hz;
    assert(QueryPerformanceFrequency(&hz) && hz.QuadPart > 0);
    assert(b.limit.cpu == 200000);
    assert(4 * b.limit.wall >= (uint64_t)hz.QuadPart);
    assert(4 * (b.limit.wall - 1) < (uint64_t)hz.QuadPart);
    Sleep(300);
#else
    assert(b.limit.cpu == 20000000 && b.limit.wall == 250000000);
    struct timespec delay = {0, 300000000};
    struct timespec remaining;
    while (nanosleep(&delay, &remaining) != 0) {
        assert(errno == EINTR);
        delay = remaining;
    }
#endif
    assert(lando_clock_poll(&b) == LANDO_CLOCK_EXPIRED);
    lando_clock_sample now;
    assert(lando_clock_read(&now));
    assert(now.wall - b.start.wall >= b.limit.wall && now.cpu - b.start.cpu < b.limit.cpu);

    assert(lando_clock_start(&b) == LANDO_CLOCK_RUNNING);
    while (lando_clock_poll(&b) == LANDO_CLOCK_RUNNING) {}
    assert(b.status == LANDO_CLOCK_EXPIRED);
    assert(lando_clock_read(&now));
    // A descheduled thread may hit the wall budget before accumulating
    // 20 ms of CPU. Both are correct. Verify the CPU source independently
    // under the driver's process watchdog without changing either limit.
    assert(now.cpu - b.start.cpu >= b.limit.cpu || now.wall - b.start.wall >= b.limit.wall);
    while (now.cpu - b.start.cpu < b.limit.cpu) {
        assert(lando_clock_read(&now));
        assert(now.cpu >= b.start.cpu);
    }
    puts("Clock boundaries, failures, wall sleep and busy thread passed");
    return 0;
}
