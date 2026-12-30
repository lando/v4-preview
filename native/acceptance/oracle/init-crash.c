#define _GNU_SOURCE
#include <dlfcn.h>
#include <signal.h>
#include <stdatomic.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

static int interrupt(int result, const char *to) {
    if (result != 0) return result;
    const char *checkpoint = getenv("LANDO_INIT_CRASH");
    if (!checkpoint) checkpoint = "hugo.toml";
    const char *base = strrchr(to, '/');
    base = base ? base + 1 : to;
    if (!strcmp(base, "transaction.json")) {
        static _Atomic unsigned publications;
        unsigned count = atomic_fetch_add(&publications, 1);
        if ((count == 0 && !strcmp(checkpoint, "staging")) ||
            (count == 1 && !strcmp(checkpoint, "committing"))) kill(getpid(), SIGKILL);
    } else if (!strcmp(base, checkpoint)) {
        kill(getpid(), SIGKILL);
    }
    return result;
}

int link(const char *from, const char *to) {
    int (*next)(const char *, const char *) = dlsym(RTLD_NEXT, "link");
    return interrupt(next(from, to), to);
}

int linkat(int fromdir, const char *from, int todir, const char *to, int flags) {
    int (*next)(int, const char *, int, const char *, int) = dlsym(RTLD_NEXT, "linkat");
    return interrupt(next(fromdir, from, todir, to, flags), to);
}

int rename(const char *from, const char *to) {
    int (*next)(const char *, const char *) = dlsym(RTLD_NEXT, "rename");
    return interrupt(next(from, to), to);
}

int renameat(int fromdir, const char *from, int todir, const char *to) {
    int (*next)(int, const char *, int, const char *) = dlsym(RTLD_NEXT, "renameat");
    return interrupt(next(fromdir, from, todir, to), to);
}

int unlink(const char *path) {
    const char *checkpoint = getenv("LANDO_INIT_CRASH");
    const char *base = strrchr(path, '/');
    if (checkpoint && !strcmp(checkpoint, "recipe-removal") &&
        !strcmp(base ? base + 1 : path, ".lando.recipe.yml")) kill(getpid(), SIGKILL);
    int (*next)(const char *) = dlsym(RTLD_NEXT, "unlink");
    return next(path);
}
