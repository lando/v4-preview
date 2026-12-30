// Synthetic host-boundary checks. This file is not linked into the product.
#define _GNU_SOURCE
#include "../../cli/sdk_worker_linux.h"
#include <assert.h>
#include <fcntl.h>
#include <stdio.h>

#ifndef LANDO_SDK_WORKER
#error "This verification requires Linux x86-64 seccomp and pidfd headers"
#endif

static uint64_t fixture(const uint8_t *test, size_t len, uint8_t *out, size_t cap) {
    assert(len == 1 && cap == SDK_RESULT);
    switch (*test) {
    case 'w':
        (void)write(9, "forbidden", 9);
        break;
    case 'f':
        (void)open("/dev/null", O_RDONLY);
        break;
    case 'n':
        (void)socket(AF_UNIX, SOCK_STREAM, 0);
        break;
    case 'p':
        (void)fork();
        break;
    case 'x':
        (void)mmap(NULL, 4096, PROT_READ | PROT_EXEC, MAP_PRIVATE | MAP_ANONYMOUS, -1, 0);
        break;
    case 'd': {
        const uint8_t frame[] = {1, 0, 'Y'};
        assert(write(SDK_FD, frame, sizeof(frame)) == sizeof(frame));
        break;
    }
    case 's':
        for (;;) { __asm__ volatile("" ::: "memory"); }
    case 'm':
        if (mmap(NULL, 256u * 1024 * 1024, PROT_READ | PROT_WRITE,
                 MAP_PRIVATE | MAP_ANONYMOUS, -1, 0) != MAP_FAILED) return 0;
        break;
    default:
        break;
    }
    out[0] = 'Y';
    return 1;
}

// Deliberately deny parent kill syscalls in a disposable test process.
// The child's independent wall timer must still permit a clean wait.
static void denied_parent_signal(void) {
    pid_t branch = fork();
    assert(branch >= 0);
    if (!branch) {
        struct sock_filter code[] = {
            BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, nr)),
            BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, SYS_kill, 0, 1),
            BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ERRNO | EPERM),
            BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, SYS_pidfd_send_signal, 0, 3),
            BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, args[1])),
            BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, 0, 1, 0),
            BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ERRNO | EPERM),
            BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ALLOW),
        };
        struct sock_fprog filter = { .len = sizeof(code) / sizeof(*code), .filter = code };
        assert(!prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0));
        assert(!syscall(SYS_seccomp, SECCOMP_SET_MODE_FILTER, 0, &filter));
        uint8_t out[SDK_RESULT];
        assert(sdk_supervise(fixture, NULL, (const uint8_t *)"s", 1, NULL, 0, out) == SDK_LIMIT);
        assert(waitpid(-1, NULL, WNOHANG) < 0 && errno == ECHILD);
        _exit(0);
    }
    int status;
    assert(waitpid(branch, &status, 0) == branch);
    assert(WIFEXITED(status) && WEXITSTATUS(status) == 0);
}

int main(void) {
    uint8_t out[SDK_RESULT];
    int canary[2];
    assert(pipe(canary) == 0);
    assert(dup2(canary[1], 9) == 9);
    assert(fcntl(canary[0], F_SETFL, O_NONBLOCK) == 0);
    for (const char *t = "wfnpxd"; *t; t++) {
        out[0] = '-';
        assert(sdk_supervise(fixture, NULL, (const uint8_t *)t, 1, NULL, 0, out) == 0 && out[0] == '-');
    }
    char observed;
    assert(read(canary[0], &observed, 1) < 0 && errno == EAGAIN);
    close(9);
    close(canary[0]);
    close(canary[1]);
    struct timespec start;
    assert(clock_gettime(CLOCK_MONOTONIC, &start) == 0);
    assert(sdk_supervise(fixture, NULL, (const uint8_t *)"s", 1, NULL, 0, out) == SDK_LIMIT);
    assert(sdk_remaining(start) == 0);
    assert(waitpid(-1, NULL, WNOHANG) < 0 && errno == ECHILD);
    assert(sdk_supervise(fixture, NULL, (const uint8_t *)"m", 1, NULL, 0, out) == 1 && out[0] == 'Y');
    assert(waitpid(-1, NULL, WNOHANG) < 0 && errno == ECHILD);
    denied_parent_signal();
    puts("Independent child deadline worked when parent kill was denied; duplicate result rejected");
    puts("Worker denied inherited-descriptor writes, file, socket, process and executable mappings; parent deadline killed and reaped; address limit and recovery passed");
}
