#define _GNU_SOURCE
#include <stdint.h>
#include <stddef.h>

#if defined(__linux__) && defined(__has_include)
#if __has_include("sdk_engine/enabled.h")
#define LANDO_PINNED_QUICKJS 1
#endif
#endif

#ifdef LANDO_PINNED_QUICKJS
#include "sdk_engine/quickjs.h"
#include "sdk_worker_linux.h"
#ifdef LANDO_SDK_WORKER
#include <string.h>
#include <time.h>

struct budget {
    struct timespec cpu, wall;
    unsigned steps;
    int stopped;
};

static int elapsed(struct timespec start, struct timespec now, long limit) {
    time_t seconds = now.tv_sec - start.tv_sec;
    if (seconds < 0 || seconds > 1) return 1;
    long ns = seconds * 1000000000L + now.tv_nsec - start.tv_nsec;
    return ns < 0 || ns >= limit;
}

static int expired(JSRuntime *rt, void *opaque) {
    (void)rt;
    struct budget *b = opaque;
    struct timespec cpu, wall;
    if (!b->stopped)
        b->stopped = clock_gettime(CLOCK_THREAD_CPUTIME_ID, &cpu) ||
            clock_gettime(CLOCK_MONOTONIC, &wall) ||
            elapsed(b->cpu, cpu, 20000000L) || elapsed(b->wall, wall, 250000000L);
    return b->stopped;
}

// The pinned build calls this before every guest bytecode dispatch.
int lando_sdk_step(JSRuntime *rt) {
    struct budget *b = JS_GetRuntimeOpaque(rt);
    if (!b || b->steps >= 100000 || b->stopped) {
        if (b) b->stopped = 1;
        return 1;
    }
    return (++b->steps % 256 == 0) && expired(rt, b);
}

static int remove_random(JSContext *ctx) {
    JSValue global = JS_GetGlobalObject(ctx);
    JSValue math = JS_GetPropertyStr(ctx, global, "Math");
    JSAtom random = JS_NewAtom(ctx, "random");
    int ok = !JS_IsException(math) && random != JS_ATOM_NULL &&
             JS_DeleteProperty(ctx, math, random, 0) == 1;
    JS_FreeAtom(ctx, random);
    JS_FreeValue(ctx, math);
    JS_FreeValue(ctx, global);
    return ok;
}

// SDK v1 requires a strict script with a function completion value.
// Invoke that function once and copy only a printable ASCII string result.
static uint64_t sdk_guest_eval(const uint8_t *source, size_t len, uint8_t *out, size_t cap) {
    if (!source || !len || len > 16384 || memchr(source, 0, len) || !out || cap != 256) return 0;
    // QuickJS requires an extra terminator. No path is opened by this adapter.
    char text[16385];
    memcpy(text, source, len);
    text[len] = 0;
    struct budget b = {0};
    if (clock_gettime(CLOCK_THREAD_CPUTIME_ID, &b.cpu) || clock_gettime(CLOCK_MONOTONIC, &b.wall)) return 0;
    JSRuntime *rt = JS_NewRuntime();
    if (!rt) return 0;
    JS_SetMemoryLimit(rt, 8 * 1024 * 1024);
    JS_SetMaxStackSize(rt, 256 * 1024);
    JS_SetRuntimeOpaque(rt, &b);
    JS_SetInterruptHandler(rt, expired, &b);
    JSContext *ctx = JS_NewContextRaw(rt);
    uint64_t status = 0;
    if (!ctx) goto teardown;
    JSValue fn = JS_UNDEFINED, result = JS_UNDEFINED;
    if (JS_AddIntrinsicBaseObjects(ctx) || JS_AddIntrinsicEval(ctx) || !remove_random(ctx) ||
        expired(rt, &b)) goto done;
    // There is no module loader, native callback, libc binding or job pump.
    fn = JS_Eval(ctx, text, len, "<sdk-v1>", JS_EVAL_TYPE_GLOBAL | JS_EVAL_FLAG_STRICT);
    if (!JS_IsFunction(ctx, fn) || expired(rt, &b) || JS_IsJobPending(rt)) goto done;
    result = JS_Call(ctx, fn, JS_UNDEFINED, 0, NULL);
    if (!JS_IsString(result) || expired(rt, &b) || JS_IsJobPending(rt)) goto done;
    size_t n;
    const char *value = JS_ToCStringLen(ctx, &n, result);
    if (value) {
        if (n && n <= cap && !expired(rt, &b)) {
            status = n;
            for (size_t i = 0; i < n; i++) {
                unsigned char c = value[i];
                if (c < 32 || c > 126) { status = 0; break; }
            }
            if (status) memcpy(out, value, n);
        }
        JS_FreeCString(ctx, value);
    }
done:
    JS_FreeValue(ctx, result);
    JS_FreeValue(ctx, fn);
    JS_FreeContext(ctx);
teardown:
    JS_FreeRuntime(rt);
    return expired(NULL, &b) ? 257 : status;
}
#endif
#endif

uint64_t lando_sdk_evaluator_v1(void) {
#ifdef LANDO_SDK_WORKER
    return 1;
#else
    return 0;
#endif
}

uint64_t lando_sdk_evaluate_v1(const uint8_t *source, size_t len, uint8_t *out, size_t cap) {
#ifdef LANDO_SDK_WORKER
    if (!source || !len || len > 16384 || memchr(source, 0, len) || !out || cap != SDK_RESULT) return 0;
    return sdk_supervise(sdk_guest_eval, source, len, out);
#else
    (void)source; (void)len; (void)out; (void)cap;
    return 0;
#endif
}
