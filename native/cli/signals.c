#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <signal.h>
#include <stdint.h>
#include <string.h>

static int cancel_r = -1;
static int cancel_w = -1;

#if defined(_WIN32)
#include <io.h>
#include <windows.h>

static volatile LONG armed;

static BOOL WINAPI on_control(DWORD event) {
    if (event != CTRL_C_EVENT && event != CTRL_BREAK_EVENT) return FALSE;
    if (!InterlockedExchange(&armed, 0)) return FALSE;
    unsigned char byte = SIGINT;
    return _write(cancel_w, &byte, 1) == 1;
}

// Blood names the handles each child inherits, so what the caller left open goes no further.
void lando_seal_descriptors(void) {}

uint32_t lando_install_signals(void) {
    int fds[2];
    if (cancel_r >= 0) return 1;
    if (_pipe(fds, 256, _O_BINARY | _O_NOINHERIT) != 0) return 0;
    cancel_r = fds[0];
    cancel_w = fds[1];
    armed = 1;
    if (SetConsoleCtrlHandler(on_control, TRUE)) return 1;
    _close(cancel_r);
    _close(cancel_w);
    cancel_r = cancel_w = -1;
    return 0;
}

uint32_t lando_take_signal(void) {
    DWORD available = 0;
    unsigned char byte;
    if (cancel_r < 0 || !PeekNamedPipe((HANDLE)_get_osfhandle(cancel_r), NULL, 0, NULL,
                                       &available, NULL) || !available) return 0;
    return _read(cancel_r, &byte, 1) == 1 ? byte : 0;
}

int32_t lando_prompt_input_v1(void) {
    unsigned char byte;
    int count = _read(0, &byte, 1);
    if (lando_take_signal()) return -3;
    return count == 1 ? byte : count == 0 ? -1 : -2;
}
#else
#include <poll.h>
#include <unistd.h>
#if defined(__linux__)
#include <sys/syscall.h>
#endif

static volatile sig_atomic_t armed;

static void on_sig(int sig) {
    unsigned char byte = (unsigned char)sig;
    if (!armed) {
        _exit(128 + sig);
    }
    armed = 0;
    ssize_t wrote = write(cancel_w, &byte, 1);
    (void)wrote;
    signal(sig, SIG_DFL);
}

static int ignored(int sig) {
    struct sigaction prev;
    memset(&prev, 0, sizeof prev);
    if (sigaction(sig, NULL, &prev) != 0) return 0;
    if (prev.sa_flags & SA_SIGINFO) return 0;
    return prev.sa_handler == SIG_IGN;
}

// Background services outlive this command. Without this they would hold every
// descriptor the caller left open, such as a flock or a pipe it waits on.
void lando_seal_descriptors(void) {
#if defined(__linux__) && defined(SYS_close_range)
    if (syscall(SYS_close_range, 3u, ~0u, 4u /* CLOSE_RANGE_CLOEXEC */) == 0) return;
#endif
    long limit = sysconf(_SC_OPEN_MAX);
    if (limit < 0 || limit > 65536) limit = 65536;
    for (int fd = 3; fd < limit; fd++) {
        int flags = fcntl(fd, F_GETFD);
        if (flags >= 0) fcntl(fd, F_SETFD, flags | FD_CLOEXEC);
    }
}

uint32_t lando_install_signals(void) {
    int fds[2];
    if (cancel_r >= 0) return 1;
    if (pipe(fds) != 0) return 0;
    cancel_r = fds[0];
    cancel_w = fds[1];
    fcntl(cancel_r, F_SETFD, FD_CLOEXEC);
    fcntl(cancel_w, F_SETFD, FD_CLOEXEC);
    fcntl(cancel_r, F_SETFL, O_NONBLOCK);
    fcntl(cancel_w, F_SETFL, O_NONBLOCK);
    armed = 1;

    struct sigaction sa;
    memset(&sa, 0, sizeof sa);
    sa.sa_handler = on_sig;
    sigemptyset(&sa.sa_mask);

    if (sigaction(SIGINT, &sa, NULL) != 0) return 0;
    if (sigaction(SIGTERM, &sa, NULL) != 0) return 0;
    if (!ignored(SIGHUP) && sigaction(SIGHUP, &sa, NULL) != 0) return 0;
    return 1;
}

uint32_t lando_take_signal(void) {
    unsigned char byte = 0;
    ssize_t n = read(cancel_r, &byte, 1);
    if (n == 1) return byte;
    return 0;
}

int32_t lando_prompt_input_v1(void) {
    struct pollfd fds[] = {{STDIN_FILENO, POLLIN, 0}, {cancel_r, POLLIN, 0}};
    for (;;) {
        if (poll(fds, 2, -1) < 0) {
            if (errno == EINTR) continue;
            return -2;
        }
        if (fds[1].revents & POLLIN) return -3;
        uint8_t byte;
        ssize_t count = read(STDIN_FILENO, &byte, 1);
        if (count < 0 && errno == EINTR) continue;
        return count == 1 ? byte : count == 0 ? -1 : -2;
    }
}
#endif

int32_t lando_cancel_fd(void) { return cancel_r; }
