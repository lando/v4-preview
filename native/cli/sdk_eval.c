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
#include <sys/stat.h>
#include <sys/vfs.h>
#include <linux/magic.h>
#include <stdio.h>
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
static int sdk_valid_input(const uint8_t *s, size_t n) {
    if (n > 64 || (n && (!s || s[0] == '-'))) return 0;
    for (size_t i = 0; i < n; i++) {
        uint8_t c = s[i];
        if (!((c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') ||
              (c >= '0' && c <= '9') || c == ' ' || c == '_' || c == '-')) return 0;
    }
    return 1;
}

static uint64_t sdk_guest_eval(const uint8_t *source, size_t len, const uint8_t *input,
                               size_t input_len, uint8_t *out, size_t cap) {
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
    JSValue fn = JS_UNDEFINED, result = JS_UNDEFINED, argument = JS_UNDEFINED;
    if (JS_AddIntrinsicBaseObjects(ctx) || JS_AddIntrinsicEval(ctx) || !remove_random(ctx) ||
        expired(rt, &b)) goto done;
    // There is no module loader, native callback, libc binding or job pump.
    fn = JS_Eval(ctx, text, len, "<sdk-v1>", JS_EVAL_TYPE_GLOBAL | JS_EVAL_FLAG_STRICT);
    if (!JS_IsFunction(ctx, fn) || expired(rt, &b) || JS_IsJobPending(rt)) goto done;
    if (input_len) {
        argument = JS_NewObject(ctx);
        JSValue args = JS_NewObject(ctx);
        if (JS_IsException(argument) || JS_IsException(args) ||
            JS_DefinePropertyValueStr(ctx, args, "value", JS_NewStringLen(ctx, (const char *)input, input_len),
                                      JS_PROP_ENUMERABLE) <= 0 || JS_PreventExtensions(ctx, args) <= 0) {
            JS_FreeValue(ctx, args);
            goto done;
        }
        if (JS_DefinePropertyValueStr(ctx, argument, "args", args, JS_PROP_ENUMERABLE) <= 0 ||
            JS_PreventExtensions(ctx, argument) <= 0) goto done;
    }
    result = JS_Call(ctx, fn, JS_UNDEFINED, input_len ? 1 : 0, input_len ? &argument : NULL);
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
    JS_FreeValue(ctx, argument);
    JS_FreeValue(ctx, result);
    JS_FreeValue(ctx, fn);
    JS_FreeContext(ctx);
teardown:
    JS_FreeRuntime(rt);
    return expired(NULL, &b) ? 257 : status;
}
static int sdk_procfs(void) {
    struct statfs fs;
    return !statfs("/proc", &fs) && fs.f_type == PROC_SUPER_MAGIC;
}

static void sdk_exec_child(int fd, pid_t parent, struct timespec start) {
    sdk_child_setup(fd, parent, start);
    if (fcntl(SDK_FD, F_SETFD, 0) || chdir("/") ||
        prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) || !sdk_procfs()) _exit(1);
    char *const argv[] = { "lando", "__internal:sdk-worker-v1", NULL };
    char *const environment[] = { NULL };
    execve("/proc/self/exe", argv, environment);
    _exit(1);
}

static int sdk_peer(struct ucred *peer) {
    int domain, type;
    socklen_t size = sizeof(int);
    if (getsockopt(SDK_FD, SOL_SOCKET, SO_DOMAIN, &domain, &size) || domain != AF_UNIX ||
        getsockopt(SDK_FD, SOL_SOCKET, SO_TYPE, &type, &size) || type != SOCK_SEQPACKET) return 0;
    size = sizeof(*peer);
    if (getsockopt(SDK_FD, SOL_SOCKET, SO_PEERCRED, peer, &size) || size != sizeof(*peer) ||
        peer->pid <= 1 || peer->pid != getppid() || peer->uid != getuid() || peer->gid != getgid()) return 0;
    char parent_exe[64];
    struct stat mine, theirs;
    snprintf(parent_exe, sizeof(parent_exe), "/proc/%d/exe", peer->pid);
    return sdk_procfs() && !stat("/proc/self/exe", &mine) && !stat(parent_exe, &theirs) &&
           mine.st_dev == theirs.st_dev && mine.st_ino == theirs.st_ino;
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

uint64_t lando_sdk_worker_v1(void) {
#ifdef LANDO_SDK_WORKER
    extern char **environ;
    struct ucred peer;
    if (!environ || *environ || !lando_ordinary_process() ||
        prctl(PR_GET_NO_NEW_PRIVS, 0, 0, 0, 0) != 1 ||
        prctl(PR_SET_DUMPABLE, 0, 0, 0, 0) || !sdk_peer(&peer)) return 2;
    struct sdk_request request;
    uint8_t bytes[16384 + 64];
    struct iovec iov[] = { { &request, sizeof(request) }, { bytes, sizeof(bytes) } };
    union { struct cmsghdr aligned; char bytes[CMSG_SPACE(sizeof(struct ucred))]; } control;
    struct msghdr msg = { .msg_iov = iov, .msg_iovlen = 2,
                          .msg_control = control.bytes, .msg_controllen = sizeof(control.bytes) };
    struct pollfd gate = { .fd = SDK_FD, .events = POLLIN };
    if (poll(&gate, 1, SDK_WALL_MS) != 1) return 2;
    ssize_t n = recvmsg(SDK_FD, &msg, MSG_CMSG_CLOEXEC);
    struct cmsghdr *c = CMSG_FIRSTHDR(&msg);
    if (n < (ssize_t)sizeof(request) || (msg.msg_flags & (MSG_TRUNC | MSG_CTRUNC)) ||
        !c || c->cmsg_level != SOL_SOCKET || c->cmsg_type != SCM_CREDENTIALS ||
        c->cmsg_len != CMSG_LEN(sizeof(struct ucred)) || CMSG_NXTHDR(&msg, c)) return 2;
    struct ucred sent;
    memcpy(&sent, CMSG_DATA(c), sizeof(sent));
    if (sent.pid != peer.pid || sent.uid != peer.uid || sent.gid != peer.gid ||
        getppid() != peer.pid || request.version != 1 || request.reserved ||
        !request.source_len || request.source_len > 16384 || request.input_len > 64 ||
        n != (ssize_t)(sizeof(request) + request.source_len + request.input_len) ||
        request.start.tv_sec < 0 || request.start.tv_nsec < 0 ||
        request.start.tv_nsec >= 1000000000L || sdk_remaining(request.start) <= 0 ||
        !sdk_valid_input(bytes + request.source_len, request.input_len) ||
        syscall(SYS_close_range, 0u, 2u, 0u) || syscall(SYS_close_range, 4u, UINT_MAX, 0u) ||
        !sdk_limit(RLIMIT_NOFILE, 4) || shutdown(SDK_FD, SHUT_RD) || !sdk_install_filter()) return 2;
    uint8_t packet[SDK_PACKET];
    sdk_send_result(sdk_guest_eval(bytes, request.source_len, bytes + request.source_len,
                                  request.input_len, packet + 2, SDK_RESULT), packet);
#endif
    return 2;
}

uint64_t lando_sdk_evaluate_v1(const uint8_t *source, size_t len, const uint8_t *input,
                               size_t input_len, uint8_t *out, size_t cap) {
#ifdef LANDO_SDK_WORKER
    if (!source || !len || len > 16384 || memchr(source, 0, len) || !out || cap != SDK_RESULT) return 0;
    if (!sdk_valid_input(input, input_len)) return 0;
    return sdk_supervise(NULL, sdk_exec_child, source, len, input, input_len, out);
#else
    (void)source; (void)len; (void)input; (void)input_len; (void)out; (void)cap;
    return 0;
#endif
}
