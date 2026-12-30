// A descriptor left open by the caller stays usable but does not reach a child.
#include <assert.h>
#include <fcntl.h>
#include <stdlib.h>
#include <sys/wait.h>
#include <unistd.h>

void lando_seal_descriptors(void);

static int child_sees(int fd) {
    char path[64], *digits = path + 32;
    *digits = 0;
    do { *--digits = (char)('0' + fd % 10); fd /= 10; } while (fd);
    pid_t child = fork();
    if (child == 0) {
        execl("/bin/sh", "sh", "-c", "test -e \"/dev/fd/$1\"", "sh", digits, (char *)0);
        _exit(127);
    }
    int status = 0;
    assert(waitpid(child, &status, 0) == child && WIFEXITED(status) && WEXITSTATUS(status) != 127);
    return WEXITSTATUS(status) == 0;
}

int main(void) {
    int low = open("/dev/null", O_RDONLY), high = fcntl(low, F_DUPFD, 200);
    assert(low >= 3 && high >= 200 && child_sees(low) && child_sees(high));
    lando_seal_descriptors();
    assert(!child_sees(low) && !child_sees(high) && child_sees(1));
    char byte;
    assert(read(low, &byte, 1) == 0 && read(high, &byte, 1) == 0);
    return 0;
}
