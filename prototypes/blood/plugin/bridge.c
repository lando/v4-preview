#include <stdint.h>
#include <string.h>
#include "quickjs.h"
#include "bundle.h"

// One invocation owns one VM. Neither borrowed slice survives this call.
// Zero means registration, invocation or result conversion failed.
uint64_t lando_greet_v1(const uint8_t *name, size_t len, uint8_t *out, size_t capacity) {
    uint64_t written = 0;
    JSRuntime *rt = JS_NewRuntime();
    if (!rt) return 0;
    JS_SetMemoryLimit(rt, 8 * 1024 * 1024);
    JSContext *ctx = JS_NewContext(rt);
    if (!ctx) {
        JS_FreeRuntime(rt);
        return 0;
    }

    JSValue args[2] = {JS_UNDEFINED, JS_UNDEFINED};
    JSValue handler = JS_UNDEFINED, input = JS_UNDEFINED, result = JS_UNDEFINED;
    const char host[] = "Object.freeze({api:1})";
    args[0] = JS_Eval(ctx, host, sizeof(host) - 1, "host", JS_EVAL_TYPE_GLOBAL);
    if (JS_IsException(args[0])) goto done;
    args[1] = JS_NewString(ctx, command);
    if (JS_IsException(args[1])) goto done;
    JSValue install = JS_Eval(ctx, plugin_source, sizeof(plugin_source) - 1,
                              "greeting.js", JS_EVAL_TYPE_GLOBAL);
    if (JS_IsFunction(ctx, install))
        handler = JS_Call(ctx, install, JS_UNDEFINED, 2, args);
    JS_FreeValue(ctx, install);
    if (!JS_IsFunction(ctx, handler)) goto done;
    input = JS_NewStringLen(ctx, (const char *)name, len);
    if (JS_IsException(input)) goto done;
    result = JS_Call(ctx, handler, JS_UNDEFINED, 1, &input);
    if (JS_IsString(result)) {
        size_t size;
        const char *text = JS_ToCStringLen(ctx, &size, result);
        if (text && size <= capacity) {
            memcpy(out, text, size);
            written = size;
        }
        if (text) JS_FreeCString(ctx, text);
    }

done:
    JS_FreeValue(ctx, result);
    JS_FreeValue(ctx, input);
    JS_FreeValue(ctx, handler);
    JS_FreeValue(ctx, args[1]);
    JS_FreeValue(ctx, args[0]);
    JS_FreeContext(ctx);
    JS_FreeRuntime(rt);
    return written;
}
