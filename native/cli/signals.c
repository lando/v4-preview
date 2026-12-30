#include <errno.h>
#include <fcntl.h>
#include <signal.h>
#include <stdint.h>
#include <string.h>
#include <unistd.h>
#include <poll.h>

static int cancel_r = -1;
static int cancel_w = -1;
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

int32_t lando_cancel_fd(void) { return cancel_r; }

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
