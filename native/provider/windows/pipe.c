// Win64 self-peer only. No caller-provided endpoint, listener thread or engine.
#ifndef _WIN32_WINNT
#define _WIN32_WINNT 0x0601
#endif
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <bcrypt.h>
#include <stdio.h>
#include <string.h>
#include "framing.h"

struct exchange {
    HANDLE cancel;
    HANDLE complete;
    ULONGLONG deadline;
};

enum { IO_EOF = -2, IO_OK = -1, IO_ERROR = 0, CANCELLED = 1, TIMED_OUT = 3, CANCEL_ERROR = 4 };

static int checkpoint(const struct exchange *x) {
    if (!x->cancel) return CANCEL_ERROR;
    DWORD status = WaitForSingleObject(x->cancel, 0);
    if (status == WAIT_OBJECT_0) return CANCELLED;
    if (status != WAIT_TIMEOUT) return CANCEL_ERROR;
    return GetTickCount64() < x->deadline ? IO_OK : TIMED_OUT;
}

// One operation at a time. Even if completion races cancellation, neither
// the OVERLAPPED nor the borrowed buffer can go out of scope until drained.
static int transfer(const struct exchange *x, HANDLE pipe, const char *send,
                    char *receive, DWORD count, int interrupt, DWORD *done) {
    int status = checkpoint(x);
    if (status != IO_OK) return status;
    OVERLAPPED op = {0};
    op.hEvent = x->complete;
    if (!ResetEvent(op.hEvent)) return IO_ERROR;
    BOOL ok = send ? WriteFile(pipe, send, count, done, &op)
                   : ReadFile(pipe, receive, count, done, &op);
    if (!ok) {
        DWORD error = GetLastError();
        if (receive && error == ERROR_BROKEN_PIPE) return IO_EOF;
        if (error != ERROR_IO_PENDING) return IO_ERROR;
        HANDLE events[] = {x->cancel, op.hEvent};
        if (interrupt && !SetEvent(x->cancel)) {
            status = CANCEL_ERROR;
        } else {
            ULONGLONG now = GetTickCount64();
            DWORD remaining = now < x->deadline ? (DWORD)(x->deadline - now) : 0;
            DWORD wake = WaitForMultipleObjects(2, events, FALSE, remaining);
            if (wake == WAIT_OBJECT_0) status = CANCELLED;
            else if (wake == WAIT_TIMEOUT) status = TIMED_OUT;
            else if (wake != WAIT_OBJECT_0 + 1) status = CANCEL_ERROR;
        }
        if (status != IO_OK) {
            CancelIoEx(pipe, &op);
            GetOverlappedResult(pipe, &op, done, TRUE);
            return status;
        }
    }
    if (!GetOverlappedResult(pipe, &op, done, FALSE))
        return receive && GetLastError() == ERROR_BROKEN_PIPE ? IO_EOF : IO_ERROR;
    if (!*done || *done > count) return IO_ERROR;
    return checkpoint(x);
}

// Writes fit the fresh pipe buffer. Drain every fragment before the next
// write so this single-threaded peer never waits for its own reader.
static int relay(const struct exchange *x, HANDLE writer, HANDLE reader,
                 const char *text, int mode, struct frame *response) {
    char bytes[512];
    size_t left = strlen(text);
    while (left) {
        DWORD count = left < sizeof(bytes) ? (DWORD)left : (DWORD)sizeof(bytes);
        if (response) count = (mode == 2 || mode == 3) ? 1 : (count > 13 ? 13 : count);
        DWORD sent = 0;
        int status = transfer(x, writer, text, NULL, count, 0, &sent);
        if (status != IO_OK) return status;
        while (sent) {
            DWORD received = 0;
            status = transfer(x, reader, NULL, bytes, sent, 0, &received);
            if (status != IO_OK) return status;
            if (response) {
                int result = frame_feed(response, bytes, received);
                if (result != -1) {
                    // A known fixture with surplus bytes is invalid even if
                    // the terminal byte happened to end a read fragment.
                    return result >= 200 && received != left ? IO_ERROR : result;
                }
            } else if (memcmp(text, bytes, received) != 0) {
                return IO_ERROR;
            }
            sent -= received;
            text += received;
            left -= received;
        }
        if (response && (mode == 2 || mode == 3)) {
            // Deliberately leave the server open after one response byte.
            DWORD received = 0;
            status = transfer(x, reader, NULL, bytes, 1, mode == 2, &received);
            return status == IO_OK ? IO_ERROR : status;
        }
    }
    return IO_OK;
}

int pipe_exchange(const char *request, const char *reply, int mode, struct frame *f) {
    if (!request || !*request || !reply || !f || mode < 0 || mode > 4) return IO_ERROR;
    struct exchange x = {NULL, NULL, GetTickCount64() + 5000};
    HANDLE server = INVALID_HANDLE_VALUE, client = INVALID_HANDLE_VALUE;
    int result = IO_ERROR;
    if (mode != 4) {
        x.cancel = CreateEventW(NULL, TRUE, mode == 1, NULL);
        if (!x.cancel) return CANCEL_ERROR;
    }
    result = checkpoint(&x);
    if (result != IO_OK) goto cleanup;
    result = IO_ERROR;
    x.complete = CreateEventW(NULL, TRUE, FALSE, NULL);
    if (!x.complete) goto cleanup;

    ULONG nonce[4];
    if (BCryptGenRandom(NULL, (PUCHAR)nonce, sizeof(nonce), BCRYPT_USE_SYSTEM_PREFERRED_RNG) != 0)
        goto cleanup;
    char path[80];
    int n = snprintf(path, sizeof(path), "\\\\.\\pipe\\lando-fixture-%08lx%08lx%08lx%08lx",
                     nonce[0], nonce[1], nonce[2], nonce[3]);
    if (n < 0 || (size_t)n >= sizeof(path)) goto cleanup;
    server = CreateNamedPipeA(path, PIPE_ACCESS_DUPLEX | FILE_FLAG_OVERLAPPED | FILE_FLAG_FIRST_PIPE_INSTANCE,
                              PIPE_TYPE_BYTE | PIPE_READMODE_BYTE | PIPE_WAIT | PIPE_REJECT_REMOTE_CLIENTS,
                              1, 4096, 4096, 0, NULL);
    if (server == INVALID_HANDLE_VALUE) goto cleanup;
    // Windows permits the client to connect immediately after creation.
    // With exactly one instance, a competing connection makes this fail.
    client = CreateFileA(path, GENERIC_READ | GENERIC_WRITE, 0, NULL, OPEN_EXISTING,
                         FILE_FLAG_OVERLAPPED | SECURITY_SQOS_PRESENT | SECURITY_ANONYMOUS, NULL);
    if (client == INVALID_HANDLE_VALUE) goto cleanup;
    result = relay(&x, client, server, request, 0, NULL);
    if (result != IO_OK) goto cleanup;
    result = relay(&x, server, client, reply, mode, f);
    if (result == IO_OK) {
        // EOF-delimited and truncated replies must exercise a real disconnect.
        if (!CloseHandle(server)) { result = IO_ERROR; goto cleanup; }
        server = INVALID_HANDLE_VALUE;
        char byte;
        DWORD received = 0;
        result = transfer(&x, client, NULL, &byte, 1, 0, &received);
        if (result == IO_EOF) result = frame_feed(f, "", 0);
        else if (result == IO_OK) result = IO_ERROR;
    }

cleanup:
    if (client != INVALID_HANDLE_VALUE) CloseHandle(client);
    if (server != INVALID_HANDLE_VALUE) CloseHandle(server);
    if (x.complete) CloseHandle(x.complete);
    if (x.cancel) CloseHandle(x.cancel);
    if (mode == 3 && result == TIMED_OUT && GetTickCount64() + 50 < x.deadline)
        return IO_ERROR;
    return result;
}
