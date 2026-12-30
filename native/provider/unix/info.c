#define _GNU_SOURCE
#include "framing.h"

#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <stddef.h>
#include <stdio.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/un.h>
#include <time.h>
#include <unistd.h>

// Shared transport ABI status codes. HTTP statuses start at 100.
enum {
    IO_ERROR = 0, CANCELLED = 1, TIMEOUT = 3, CANCEL_ERROR = 4,
    INVALID_REQUEST = 5, SOCKET_MISSING = 6, SOCKET_ACCESS = 7,
    SOCKET_REFUSED = 8, DEADLINE = 9
};

uint64_t lando_provider_monotonic_ms(void) {
    struct timespec ts;
    if (clock_gettime(CLOCK_MONOTONIC, &ts) != 0) return 0;
    return (uint64_t)ts.tv_sec * 1000 + (uint64_t)ts.tv_nsec / 1000000 + 1;
}

static int cancelled(short events) {
    if (events & (POLLERR | POLLNVAL)) return CANCEL_ERROR;
    return (events & (POLLIN | POLLHUP)) ? CANCELLED : 0;
}

static int check_cancel(int fd) {
    if (fd == -1) return 0;
    struct stat st;
    int flags = fcntl(fd, F_GETFL);
    if (flags < 0 || (flags & O_ACCMODE) != O_RDONLY ||
        fstat(fd, &st) != 0 || !S_ISFIFO(st.st_mode)) return CANCEL_ERROR;
    struct pollfd stop = {.fd = fd, .events = POLLIN};
    int ready = poll(&stop, 1, 0);
    return ready < 0 ? CANCEL_ERROR : cancelled(stop.revents);
}

uint64_t lando_provider_checkpoint(uint64_t deadline, int32_t cancel) {
    int status = check_cancel(cancel);
    if (status) return status;
    uint64_t now = lando_provider_monotonic_ms();
    return !now ? INVALID_REQUEST : now >= deadline ? DEADLINE : 0;
}

struct transfer {
    uint64_t deadline;
    int timeout_code, cancel;
};

// Returns -1 when the socket is ready. A zero-time sample checks cancellation
// even if the socket has already become readable or writable.
static int wait_socket(struct transfer t, int fd, short events) {
    struct pollfd fds[] = {{.fd = fd, .events = events}, {.fd = t.cancel, .events = POLLIN}};
    for (;;) {
        uint64_t now = lando_provider_monotonic_ms();
        if (!now) return INVALID_REQUEST;
        if (now >= t.deadline) return t.timeout_code;
        uint64_t remaining = t.deadline - now;
        int result = poll(fds, 2, (int)(remaining < 5000 ? remaining : 5000));
        if (result < 0) {
            if (errno == EINTR) continue;
            return IO_ERROR;
        }
        int stop = cancelled(fds[1].revents);
        if (stop) return stop;
        now = lando_provider_monotonic_ms();
        if (!now) return INVALID_REQUEST;
        if (now >= t.deadline) return t.timeout_code;
        if (fds[0].revents & POLLNVAL) return IO_ERROR;
        if (fds[0].revents & (events | POLLERR | POLLHUP)) return -1;
    }
}

static int connect_error(int code) {
    switch (code) {
        case ENOENT: return SOCKET_MISSING;
        case EACCES:
        case EPERM: return SOCKET_ACCESS;
        case ECONNREFUSED: return SOCKET_REFUSED;
        case ETIMEDOUT: return TIMEOUT;
        default: return IO_ERROR;
    }
}

static int exchange(struct transfer t, int fd, const struct sockaddr_un *address, socklen_t len,
                    const char *request, struct frame *frame) {
    int check = (int)lando_provider_checkpoint(t.deadline, t.cancel);
    if (check) return check == DEADLINE ? t.timeout_code : check;
    if (connect(fd, (const struct sockaddr *)address, len) < 0) {
        if (errno != EINPROGRESS) return connect_error(errno);
        int ready = wait_socket(t, fd, POLLOUT);
        if (ready != -1) return ready;
        int code;
        socklen_t size = sizeof code;
        if (getsockopt(fd, SOL_SOCKET, SO_ERROR, &code, &size) < 0) return IO_ERROR;
        if (code) return connect_error(code);
    }

    size_t remaining = strlen(request);
    while (remaining) {
        int ready = wait_socket(t, fd, POLLOUT);
        if (ready != -1) return ready;
        ssize_t sent = send(fd, request, remaining, MSG_NOSIGNAL);
        if (sent < 0 && (errno == EINTR || errno == EAGAIN || errno == EWOULDBLOCK)) continue;
        if (sent <= 0) return IO_ERROR;
        request += sent;
        remaining -= (size_t)sent;
    }

    char buffer[8192];
    for (;;) {
        int ready = wait_socket(t, fd, POLLIN);
        if (ready != -1) return ready;
        ssize_t n = recv(fd, buffer, sizeof buffer, 0);
        if (n < 0 && (errno == EINTR || errno == EAGAIN || errno == EWOULDBLOCK)) continue;
        if (n < 0) return IO_ERROR;
        int result = frame_feed(frame, buffer, (size_t)n);
        if (result != -1) {
            check = (int)lando_provider_checkpoint(t.deadline, t.cancel);
            if (check) return check == DEADLINE ? t.timeout_code : check;
            return result;
        }
    }
}

static int is_hex(uint8_t byte) {
    return (byte >= '0' && byte <= '9') || (byte >= 'a' && byte <= 'f');
}

static int is_alnum(uint8_t byte) {
    return (byte >= '0' && byte <= '9') || (byte >= 'a' && byte <= 'z') ||
        (byte >= 'A' && byte <= 'Z');
}

static int supported_target(const uint8_t *target, size_t size, uint64_t deadline) {
    if (size < 7) return 0;
    const int docker = !memcmp(target, "/v1.43", 6) || !memcmp(target, "/v1.44", 6);
    // Podman is available to the budgeted app-read entry point only.
    if (!docker && (!deadline || size < 8 || memcmp(target, "/v6.0.0", 7))) return 0;
    const size_t version = docker ? 6 : 7;
    const uint8_t *route = target + version;
    const size_t n = size - version;
    if (docker && n == 5 && !memcmp(route, "/info", 5)) return 1;
    if (!docker && n == 12 && !memcmp(route, "/libpod/info", 12)) return 1;

    // Exact wire grammar for form-encoding {"label":["dev.lando.app=APP"]}.
    static const char list[] = "/containers/json?all=true&filters=%7B%22label%22%3A%5B%22dev.lando.app%3D";
    static const char end[] = "%22%5D%7D";
    size_t head = sizeof list - 1, tail = sizeof end - 1;
    if (n > head + tail && n <= head + tail + 128 &&
        !memcmp(route, list, head) && !memcmp(route + n - tail, end, tail)) {
        if (!is_alnum(route[head])) return 0;
        for (size_t i = head + 1; i < n - tail; ++i) {
            uint8_t c = route[i];
            if (!is_alnum(c) && c != '-' && c != '.' && c != '_') return 0;
        }
        return 1;
    }
    static const char inspect[] = "/containers/";
    size_t prefix = sizeof inspect - 1;
    if (n != prefix + 64 + 5 || memcmp(route, inspect, prefix) ||
        memcmp(route + prefix + 64, "/json", 5)) return 0;
    for (size_t i = prefix; i < prefix + 64; ++i) if (!is_hex(route[i])) return 0;
    return 1;
}

uint64_t lando_provider_get_until(const uint8_t *path, size_t plen,
                            const uint8_t *target, size_t tlen, int32_t cancel, uint64_t deadline,
                            uint8_t *out, size_t capacity, uint64_t *length, size_t slots,
                            uint8_t *minimum, size_t min_cap, uint8_t *maximum, size_t max_cap) {
    struct sockaddr_un address = {.sun_family = AF_UNIX};
    if (slots != 3 || !plen || plen >= sizeof address.sun_path ||
        path[0] != '/' || memchr(path, 0, plen)) return INVALID_REQUEST;
    if (!supported_target(target, tlen, deadline)) return INVALID_REQUEST;
    char request[512];
    int length_written = snprintf(request, sizeof request,
        "GET %.*s HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n", (int)tlen, (const char *)target);
    if (length_written < 0 || (size_t)length_written >= sizeof request) return INVALID_REQUEST;
    length[0] = length[1] = length[2] = 0;
    struct transfer t = {.deadline = deadline, .timeout_code = DEADLINE, .cancel = cancel};
    if (!deadline) {
        uint64_t now = lando_provider_monotonic_ms();
        if (!now) return INVALID_REQUEST;
        t.deadline = now + 5000;
        t.timeout_code = TIMEOUT;
    }
    memcpy(address.sun_path, path, plen);
    int fd = socket(AF_UNIX, SOCK_STREAM | SOCK_NONBLOCK | SOCK_CLOEXEC, 0);
    if (fd < 0) return IO_ERROR;
    struct frame frame;
    frame_init(&frame, out, capacity);
    int result = exchange(t, fd, &address,
                          (socklen_t)(offsetof(struct sockaddr_un, sun_path) + plen + 1), request, &frame);
    close(fd);
    if (result >= 200) {
        length[0] = frame.used;
        if (result == 400) {
            size_t low = strlen(frame.low), high = strlen(frame.high);
            if (low > min_cap || high > max_cap) return IO_ERROR;
            if (low) memcpy(minimum, frame.low, low);
            if (high) memcpy(maximum, frame.high, high);
            length[1] = low;
            length[2] = high;
        }
    }
    return (uint64_t)result;
}

uint64_t lando_provider_get_v2(const uint8_t *path, size_t plen,
                            const uint8_t *target, size_t tlen, int32_t cancel,
                            uint8_t *out, size_t capacity, uint64_t *length, size_t slots,
                            uint8_t *minimum, size_t min_cap, uint8_t *maximum, size_t max_cap) {
    return lando_provider_get_until(path, plen, target, tlen, cancel, 0,
                                    out, capacity, length, slots, minimum, min_cap, maximum, max_cap);
}
