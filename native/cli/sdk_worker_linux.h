#ifndef LANDO_SDK_WORKER_LINUX_H
#define LANDO_SDK_WORKER_LINUX_H

// Linux x86-64, for the single, synchronous SDK CLI invocation. The parent
// retains the admitted bytes and forks a child before any guest code runs.
#include <errno.h>
#include <limits.h>
#include <linux/audit.h>
#include <linux/filter.h>
#include <linux/seccomp.h>
#include <poll.h>
#include <signal.h>
#include <stddef.h>
#include <stdint.h>
#include <string.h>
#include <sys/mman.h>
#include <sys/prctl.h>
#include <sys/resource.h>
#include <sys/socket.h>
#include <sys/syscall.h>
#include <sys/wait.h>
#include <sys/time.h>
#include <fcntl.h>
#include <time.h>
#include <unistd.h>
#include "ordinary.h"

#if defined(__linux__) && defined(__x86_64__) && defined(SYS_close_range) && \
    defined(SYS_pidfd_open) && defined(SYS_pidfd_send_signal) && defined(SYS_seccomp)
#define LANDO_SDK_WORKER 1

enum { SDK_FD = 3, SDK_RESULT = 65534, SDK_LIMIT = 65535, SDK_PACKET = SDK_RESULT + 2, SDK_WALL_MS = 500 };
typedef uint64_t (*sdk_guest)(const uint8_t *, size_t, uint8_t *, size_t);

#define SDK_ALLOW BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ALLOW)
#define SDK_KILL BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_KILL_PROCESS)
#define SDK_NR(n) BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, SYS_##n, 0, 1), SDK_ALLOW
#define SDK_ARG(n) BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, args[n]))

static int sdk_install_filter(void) {
    struct sock_filter code[] = {
        BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, arch)),
        BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, AUDIT_ARCH_X86_64, 1, 0),
        SDK_KILL,
        BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, nr)),
        SDK_NR(exit_group), SDK_NR(exit),
        SDK_NR(brk), SDK_NR(munmap), SDK_NR(mremap),
        SDK_NR(clock_gettime), SDK_NR(gettimeofday),
        // Only private anonymous non-executable memory can be mapped.
        BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, SYS_mmap, 0, 7),
        SDK_ARG(2),
        BPF_JUMP(BPF_JMP | BPF_JSET | BPF_K, ~(PROT_READ | PROT_WRITE), 0, 1),
        SDK_KILL,
        SDK_ARG(3),
        BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, MAP_PRIVATE | MAP_ANONYMOUS, 0, 1),
        SDK_ALLOW,
        SDK_KILL,
        // The connected socket may only send one small framed result.
        BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, SYS_write, 0, 8),
        SDK_ARG(0),
        BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, SDK_FD, 0, 6),
        BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, args[2]) + 4),
        BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, 0, 0, 4),
        SDK_ARG(2),
        BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, 0, 2, 0),
        BPF_JUMP(BPF_JMP | BPF_JGT | BPF_K, SDK_PACKET, 1, 0),
        SDK_ALLOW,
        SDK_KILL,
    };
    struct sock_fprog filter = { .len = sizeof(code) / sizeof(*code), .filter = code };
    return !prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) &&
           !syscall(SYS_seccomp, SECCOMP_SET_MODE_FILTER, 0, &filter);
}
#undef SDK_ALLOW
#undef SDK_KILL
#undef SDK_NR
#undef SDK_ARG

static int sdk_limit(int resource, rlim_t max) {
    struct rlimit existing;
    if (getrlimit(resource, &existing)) return 0;
    if (existing.rlim_max < max) max = existing.rlim_max;
    if (existing.rlim_cur < max) max = existing.rlim_cur;
    struct rlimit limit = { max, max };
    return setrlimit(resource, &limit) == 0;
}

static int sdk_remaining(struct timespec start) {
    struct timespec now;
    if (clock_gettime(CLOCK_MONOTONIC, &now)) return -1;
    time_t seconds = now.tv_sec - start.tv_sec;
    if (seconds < 0 || seconds > 1) return 0;
    long ns = seconds * 1000000000L + now.tv_nsec - start.tv_nsec;
    if (ns < 0 || ns >= SDK_WALL_MS * 1000000L) return 0;
    return (int)((SDK_WALL_MS * 1000000L - ns + 999999L) / 1000000L);
}

// ITIMER_REAL survives exec. It is armed before the trusted loader runs.
static int sdk_arm_child_wall(struct timespec start) {
    int ms = sdk_remaining(start);
    if (ms <= 0) return 0;
    struct sigaction terminate = { .sa_handler = SIG_DFL };
    struct itimerval deadline = { .it_value = { .tv_usec = ms * 1000 } };
    return !sigemptyset(&terminate.sa_mask) && !sigaction(SIGALRM, &terminate, NULL) &&
           !setitimer(ITIMER_REAL, &deadline, NULL);
}

static void sdk_child_setup(int fd, pid_t parent, struct timespec start) {
    sigset_t blocked;
    if (sigfillset(&blocked) || sigprocmask(SIG_SETMASK, &blocked, NULL) ||
        prctl(PR_SET_PDEATHSIG, SIGKILL, 0, 0, 0) || getppid() != parent ||
        prctl(PR_SET_DUMPABLE, 0, 0, 0, 0) || !sdk_arm_child_wall(start) ||
        sigdelset(&blocked, SIGALRM) || sigprocmask(SIG_SETMASK, &blocked, NULL)) _exit(1);
    if (fd != SDK_FD && dup2(fd, SDK_FD) != SDK_FD) _exit(1);
    if (syscall(SYS_close_range, 0u, 2u, 0u) ||
        syscall(SYS_close_range, 4u, UINT_MAX, 0u)) _exit(1);
    if (!sdk_limit(RLIMIT_AS, 128u * 1024 * 1024) || !sdk_limit(RLIMIT_CPU, 1) ||
        !sdk_limit(RLIMIT_CORE, 0) || !sdk_limit(RLIMIT_FSIZE, 0) ||
        !sdk_limit(RLIMIT_NPROC, 0)) _exit(1);
}

static void sdk_send_result(uint64_t result, uint8_t *packet) {
    if (result > SDK_LIMIT) _exit(1);
    packet[0] = (uint8_t)result;
    packet[1] = (uint8_t)(result >> 8);
    size_t bytes = result <= SDK_RESULT ? result + 2 : 2;
    _exit(write(SDK_FD, packet, bytes) == (ssize_t)bytes ? 0 : 1);
}

static void sdk_child(int fd, pid_t parent, sdk_guest guest, const uint8_t *src, size_t len,
                      struct timespec start) {
    sdk_child_setup(fd, parent, start);
    struct pollfd gate = { .fd = SDK_FD, .events = POLLIN };
    unsigned char go;
    if (poll(&gate, 1, SDK_WALL_MS) != 1 ||
        read(SDK_FD, &go, 1) != 1 || go != 1 ||
        !sdk_limit(RLIMIT_NOFILE, 4) || !sdk_install_filter()) _exit(1);
    uint8_t packet[SDK_PACKET];
    sdk_send_result(guest(src, len, packet + 2, SDK_RESULT), packet);
}

typedef void (*sdk_launch)(int, pid_t, struct timespec);
struct sdk_request {
    struct timespec start;
    uint32_t version, source_len, input_len, reserved;
};

static int sdk_send_request(int fd, struct timespec start, const uint8_t *src, size_t len,
                            const uint8_t *input, size_t input_len) {
    struct sdk_request request = { start, 1, (uint32_t)len, (uint32_t)input_len, 0 };
    struct iovec parts[] = { { &request, sizeof(request) }, { (void *)src, len },
                             { (void *)input, input_len } };
    struct msghdr msg = { .msg_iov = parts, .msg_iovlen = 3 };
    return sendmsg(fd, &msg, MSG_NOSIGNAL) == (ssize_t)(sizeof(request) + len + input_len);
}

static uint64_t sdk_supervise(sdk_guest guest, sdk_launch launch, const uint8_t *src, size_t len,
                              const uint8_t *input, size_t input_len, uint8_t *out) {
    struct sigaction child_action;
    struct timespec start;
    if (!lando_ordinary_process() || sigaction(SIGCHLD, NULL, &child_action) ||
        child_action.sa_handler != SIG_DFL || (child_action.sa_flags & SA_NOCLDWAIT) ||
        clock_gettime(CLOCK_MONOTONIC, &start)) return 0;
    int channel[2];
    if (socketpair(AF_UNIX, SOCK_SEQPACKET | SOCK_NONBLOCK | SOCK_CLOEXEC, 0, channel)) return 0;
    int pass_credentials = 1;
    if (launch && setsockopt(channel[1], SOL_SOCKET, SO_PASSCRED, &pass_credentials, sizeof(int))) {
        close(channel[0]); close(channel[1]); return 0;
    }
    pid_t parent = getpid(), child = fork();
    if (child == 0) {
        if (launch) launch(channel[1], parent, start);
        else sdk_child(channel[1], parent, guest, src, len, start);
        _exit(1);
    }
    close(channel[1]);
    if (child < 0) { close(channel[0]); return 0; }

    int pidfd = syscall(SYS_pidfd_open, child, 0);
    int ready = 0, timed_out = 0, status;
    const unsigned char go = 1;
    if (pidfd >= 0 && !syscall(SYS_pidfd_send_signal, pidfd, 0, NULL, 0) &&
        sdk_remaining(start) > 0 &&
        (launch ? sdk_send_request(channel[0], start, src, len, input, input_len) :
                  send(channel[0], &go, 1, MSG_NOSIGNAL) == 1)) {
        struct pollfd waiter = { .fd = pidfd, .events = POLLIN };
        for (;;) {
            int ms = sdk_remaining(start);
            if (ms <= 0) { timed_out = ms == 0; break; }
            int n = poll(&waiter, 1, ms);
            if (n < 0 && errno == EINTR) continue;
            if (n < 0) break;
            if (n > 0 && waiter.revents & POLLIN) {
                ms = sdk_remaining(start);
                ready = ms > 0;
                timed_out = ms == 0;
                break;
            }
            if (n > 0) break;
        }
    }
    if (!ready) {
        // The direct fallback names our own unreaped child. If pidfd setup
        // failed, the child has never received permission to start the VM.
        if (pidfd < 0 || syscall(SYS_pidfd_send_signal, pidfd, SIGKILL, NULL, 0))
            (void)kill(child, SIGKILL);
    }
    pid_t reaped;
    do { reaped = waitpid(child, &status, 0); } while (reaped < 0 && errno == EINTR);
    uint8_t packet[SDK_PACKET];
    ssize_t n = ready && reaped == child && WIFEXITED(status) && WEXITSTATUS(status) == 0 ?
        recv(channel[0], packet, sizeof(packet), MSG_TRUNC) : -1;
    uint8_t extra;
    if (n >= 0 && recv(channel[0], &extra, sizeof(extra), MSG_TRUNC) != 0) n = -1;
    close(channel[0]);
    if (pidfd >= 0) close(pidfd);
    if (timed_out || (reaped == child && WIFSIGNALED(status) && WTERMSIG(status) == SIGALRM)) return SDK_LIMIT;
    if (n < 2 || n > SDK_PACKET) return 0;
    unsigned result = packet[0] | ((unsigned)packet[1] << 8);
    if (result == SDK_LIMIT && n == 2) return SDK_LIMIT;
    if (result > SDK_RESULT || n != (ssize_t)result + 2) return 0;
    for (unsigned i = 0; i < result; i++)
        if (packet[i + 2] < 32 || packet[i + 2] == 127) return 0;
    memcpy(out, packet + 2, result);
    return result;
}
#endif
#endif
