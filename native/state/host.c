// Narrow host adapter private to state: owner proof for a held file descriptor.
#if defined(_WIN32)
#include <stdint.h>
int64_t lando_state_fd_owner_v1(int32_t fd) { (void)fd; return 0; }
#else
#include <stdint.h>
#include <sys/stat.h>
#include <unistd.h>
int64_t lando_state_fd_owner_v1(int32_t fd) {
    struct stat st;
    if (fstat(fd, &st) != 0) return -1;
    if (st.st_uid != geteuid()) return -2;
    return 0;
}
#endif
