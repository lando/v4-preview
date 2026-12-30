#define _GNU_SOURCE
#include <dlfcn.h>
#include <limits.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

static const char *home;
static unsigned long crash_at;
static unsigned long publications;

__attribute__((constructor)) static void setup(void) {
    const char *binary = getenv("LANDO_SETUP_CRASH_BINARY");
    char executable[PATH_MAX];
    ssize_t length = readlink("/proc/self/exe", executable, sizeof executable - 1);
    if (!binary || length < 0) return;
    executable[length] = '\0';
    if (strcmp(binary, executable) != 0) return;
    home = getenv("HOME");
    const char *point = getenv("LANDO_SETUP_CRASH_AT");
    if (point) crash_at = strtoul(point, NULL, 10);
}

static int published(int result, int dir, const char *target, const char *operation) {
    if (result != 0 || !home) return result;
    char parent[PATH_MAX], full[2 * PATH_MAX];
    if (target[0] != '/') {
        char fd[64];
        snprintf(fd, sizeof fd, "/proc/self/fd/%d", dir);
        ssize_t length = readlink(fd, parent, sizeof parent - 1);
        if (length < 0) return result;
        parent[length] = '\0';
        snprintf(full, sizeof full, "%s/%s", parent, target);
        target = full;
    }
    size_t size = strlen(home);
    if (strncmp(target, home, size) != 0 || target[size] != '/') return result;
    if (operation[0] == 'u' && !strstr(target, "/.lando-root-pending/")) return result;
    if (!strcmp(operation, "rmdir") && !strstr(target, "/.lando-root-pending")) return result;
    unsigned long point = ++publications;
    dprintf(STDERR_FILENO, "setup publication %lu %s %s\n", point, operation, target + size + 1);
    if (point == crash_at) kill(getpid(), SIGKILL);
    return result;
}

int rename(const char *from, const char *to) {
    int (*next)(const char *, const char *) = dlsym(RTLD_NEXT, "rename");
    return published(next(from, to), -1, to, "rename");
}

int renameat(int fromdir, const char *from, int todir, const char *to) {
    int (*next)(int, const char *, int, const char *) = dlsym(RTLD_NEXT, "renameat");
    return published(next(fromdir, from, todir, to), todir, to, "renameat");
}

int renameat2(int fromdir, const char *from, int todir, const char *to, unsigned flags) {
    int (*next)(int, const char *, int, const char *, unsigned) = dlsym(RTLD_NEXT, "renameat2");
    return published(next(fromdir, from, todir, to, flags), todir, to, "renameat2");
}

int linkat(int fromdir, const char *from, int todir, const char *to, int flags) {
    int (*next)(int, const char *, int, const char *, int) = dlsym(RTLD_NEXT, "linkat");
    return published(next(fromdir, from, todir, to, flags), todir, to, "linkat");
}

int unlinkat(int dir, const char *path, int flags) {
    int (*next)(int, const char *, int) = dlsym(RTLD_NEXT, "unlinkat");
    return published(next(dir, path, flags), dir, path, "unlinkat");
}

int unlink(const char *path) {
    int (*next)(const char *) = dlsym(RTLD_NEXT, "unlink");
    return published(next(path), -1, path, "unlink");
}

int rmdir(const char *path) {
    int (*next)(const char *) = dlsym(RTLD_NEXT, "rmdir");
    return published(next(path), -1, path, "rmdir");
}
