// Keep the large benchmark driver's own RSS out of the target's wait4 result.
#define _GNU_SOURCE
#include <signal.h>
#include <stdio.h>
#include <sys/resource.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

int main(int argc, char **argv) {
    if (argc < 3) return 125;
    struct timespec start, end;
    struct rusage usage;
    int status;
    if (clock_gettime(CLOCK_MONOTONIC, &start)) return 125;
    pid_t pid = fork();
    if (pid < 0) return 125;
    if (pid == 0) {
        alarm(20);
        execv(argv[2], argv + 2);
        _exit(126);
    }
    if (wait4(pid, &status, 0, &usage) != pid ||
        clock_gettime(CLOCK_MONOTONIC, &end) || !WIFEXITED(status)) return 125;
    long long ns = (end.tv_sec - start.tv_sec) * 1000000000LL + end.tv_nsec - start.tv_nsec;
    FILE *out = fopen(argv[1], "w");
    if (!out || fprintf(out, "%lld %ld\n", ns, usage.ru_maxrss) < 0 || fclose(out)) return 125;
    return WEXITSTATUS(status);
}
