#ifndef _POSIX_C_SOURCE
#define _POSIX_C_SOURCE 200809L
#endif
#include <stdint.h>
#include <string.h>
#include <time.h>
#include "quickjs.h"
#include "bundle.h"

// Test-only, reviewed static expression. Only initialize the intrinsics used here.
// No module loader, quickjs-libc, job pump or native callbacks are exposed.
// Interrupts are cooperative: these limits are not isolation for untrusted code.
enum { INTERRUPTED = 257, OVERSIZED = 258 };

struct budget {
    struct timespec cpu, wall;
    int interrupted, clock_error;
};

static int elapsed(struct timespec start, struct timespec now, long limit_ns) {
    time_t seconds = now.tv_sec - start.tv_sec;
    if (seconds < 0 || seconds > 1) return 1;
    long ns = seconds * 1000000000L + (now.tv_nsec - start.tv_nsec);
    return ns < 0 || ns >= limit_ns;
}

static int expired(JSRuntime *rt, void *opaque) {
    (void)rt;
    struct budget *b = opaque;
    struct timespec cpu, wall;
    if (b->interrupted || b->clock_error) return 1;
    if (clock_gettime(CLOCK_THREAD_CPUTIME_ID, &cpu) || clock_gettime(CLOCK_MONOTONIC, &wall)) {
        b->clock_error = 1;
        return 1;
    }
    // One budget covers evaluation, the call and conversion of the result.
    b->interrupted = elapsed(b->cpu, cpu, 20000000L) || elapsed(b->wall, wall, 250000000L);
    return b->interrupted;
}

// Borrow both slices for this call only. Failures leave out untouched.
// Zero denotes invalid arguments, clock failure or VM failure.
uint64_t lando_fixture_v1(uint64_t action, const uint8_t *input, size_t len,
                          uint8_t *out, size_t capacity) {
    if (action < 1 || action > 8 || !input || !len || len > 64 ||
        !out || !capacity || capacity > 256) return 0;

    struct budget b = {0};
    if (clock_gettime(CLOCK_THREAD_CPUTIME_ID, &b.cpu) ||
        clock_gettime(CLOCK_MONOTONIC, &b.wall)) return 0;
    JSRuntime *rt = JS_NewRuntime();
    if (!rt) return 0;
    JS_SetMemoryLimit(rt, 8 * 1024 * 1024);
    JS_SetMaxStackSize(rt, 256 * 1024);
    JS_SetInterruptHandler(rt, expired, &b);
    JSContext *ctx = JS_NewContextRaw(rt);
    if (!ctx) {
        JS_FreeRuntime(rt);
        return 0;
    }

    uint64_t status = 0;
    if (JS_AddIntrinsicBaseObjects(ctx) || JS_AddIntrinsicEval(ctx) ||
        JS_AddIntrinsicJSON(ctx) || JS_AddIntrinsicTypedArrays(ctx) ||
        JS_AddIntrinsicPromise(ctx)) goto teardown;
    JSValue fn = JS_UNDEFINED, result = JS_UNDEFINED;
    JSValue args[] = {JS_NewObject(ctx), JS_NewUint32(ctx, (uint32_t)action), JS_UNDEFINED};
    // Only own property: enumerable, non-writable and non-configurable.
    if (JS_IsException(args[0]) ||
        JS_DefinePropertyValueStr(ctx, args[0], "api", JS_NewInt32(ctx, 1), JS_PROP_ENUMERABLE) <= 0 ||
        JS_PreventExtensions(ctx, args[0]) <= 0) goto done;
    args[2] = JS_NewStringLen(ctx, (const char *)input, len);
    if (JS_IsException(args[2]) || expired(rt, &b)) goto done;
    fn = JS_Eval(ctx, plugin_source, sizeof(plugin_source) - 1, "fixture.js", JS_EVAL_TYPE_GLOBAL);
    if (!JS_IsFunction(ctx, fn) || expired(rt, &b) || JS_IsJobPending(rt)) goto done;
    result = JS_Call(ctx, fn, JS_UNDEFINED, 3, args);
    if (!JS_IsString(result) || expired(rt, &b) || JS_IsJobPending(rt)) goto done;
    size_t size;
    const char *text = JS_ToCStringLen(ctx, &size, result);
    if (text) {
        if (!expired(rt, &b)) {
            if (size > capacity) status = OVERSIZED;
            else if (size) {
                memcpy(out, text, size);
                status = size;
            }
        }
        JS_FreeCString(ctx, text);
    }

done:
    JS_FreeValue(ctx, result);
    JS_FreeValue(ctx, fn);
    for (int i = 0; i < 3; ++i) JS_FreeValue(ctx, args[i]);
teardown:
    JS_FreeContext(ctx);
    JS_FreeRuntime(rt);
    if (b.clock_error) return 0;
    return b.interrupted ? INTERRUPTED : status;
}
