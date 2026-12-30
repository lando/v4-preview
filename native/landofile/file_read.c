#ifndef _WIN32
#define _POSIX_C_SOURCE 200809L
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>
#endif
#include <stddef.h>
#include <stdint.h>

uint64_t lando_read_load_file_v1(const uint8_t *path, size_t length, uint8_t *out, size_t size) {
#ifndef _WIN32
    if (length < 2 || path[0] != '/' || memchr(path, 0, length)) return 1;
    int dir_flags = O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC;
    int fd = open("/", dir_flags);
    for (size_t i = 1; fd >= 0 && i < length;) {
        const uint8_t *slash = memchr(path + i, '/', length - i);
        size_t end = slash ? (size_t)(slash - path) : length;
        size_t n = end - i;
        char part[NAME_MAX + 1];
        if (!n || n > NAME_MAX || (n <= 2 && !memcmp(path + i, "..", n))) {
            close(fd);
            return 1;
        }
        memcpy(part, path + i, n);
        part[n] = '\0';
        int next = openat(fd, part, slash ? dir_flags : O_RDONLY | O_NOFOLLOW | O_CLOEXEC | O_NONBLOCK);
        close(fd);
        fd = next;
        i = end + 1;
    }
    if (fd < 0) return 1;
    struct stat info;
    uint64_t status = 1;
    if (!fstat(fd, &info) && S_ISREG(info.st_mode) && info.st_size >= 0 && (uint64_t)info.st_size == size) {
        size_t offset = 0;
        while (offset < size) {
            ssize_t n = read(fd, out + offset, size - offset);
            if (n < 0 && errno == EINTR) continue;
            if (n <= 0) break;
            offset += (size_t)n;
        }
        uint8_t extra;
        if (offset == size && read(fd, &extra, 1) == 0) status = 0;
    }
    close(fd);
    return status;
#else
    (void)path; (void)length; (void)out; (void)size;
    return 1;
#endif
}
