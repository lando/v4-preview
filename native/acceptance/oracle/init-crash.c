#define _GNU_SOURCE
#include <dlfcn.h>
#include <signal.h>
#include <string.h>
#include <unistd.h>

static int crash_after_scaffold(int result, const char *to) {
    const char *base = strrchr(to, '/');
    if (!result && !strcmp(base ? base + 1 : to, "hugo.toml")) kill(getpid(), SIGKILL);
    return result;
}

int link(const char *from, const char *to) {
    int (*next)(const char *, const char *) = dlsym(RTLD_NEXT, "link");
    return crash_after_scaffold(next(from, to), to);
}

int linkat(int fromdir, const char *from, int todir, const char *to, int flags) {
    int (*next)(int, const char *, int, const char *, int) = dlsym(RTLD_NEXT, "linkat");
    return crash_after_scaffold(next(fromdir, from, todir, to, flags), to);
}
