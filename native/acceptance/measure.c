// Keep Python's resident set out of the child's peak RSS at fork.
#define _DEFAULT_SOURCE
#include <sys/resource.h>
#include <sys/wait.h>
#include <time.h>
#include <stdio.h>
#include <unistd.h>

static long long now_ns(void) {
    struct timespec t;
    if (clock_gettime(CLOCK_MONOTONIC, &t)) _exit(125);
    return t.tv_sec * 1000000000LL + t.tv_nsec;
}

int main(int argc, char **argv) {
    if (argc < 3) return 125;
    struct rusage usage;
    int status;
    long long start = now_ns();
    pid_t child = fork();
    if (child == 0) {
        execv(argv[2], argv + 2);
        perror("execv");
        _exit(126);
    }
    if (child < 0 || wait4(child, &status, 0, &usage) < 0) return 125;
    long long elapsed = now_ns() - start;
    if (!WIFEXITED(status)) return 125;
    FILE *file = fopen(argv[1], "w");
    if (!file) return 125;
    fprintf(file, "%lld %ld\n", elapsed, usage.ru_maxrss);
    if (fclose(file)) return 125;
    return WEXITSTATUS(status);
}
