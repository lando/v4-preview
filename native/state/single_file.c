#define _GNU_SOURCE
#include "single_file.h"

#if defined(__linux__)
#include <errno.h>
#include <fcntl.h>
#include <inttypes.h>
#include <linux/magic.h>
#include <stdio.h>
#include <sys/random.h>
#include <sys/stat.h>
#include <sys/vfs.h>
#include <unistd.h>

static int link_staged(int proc, int file, int dir, const char *name) {
    char fd[32];
    snprintf(fd, sizeof(fd), "%d", file);
    return linkat(proc, fd, dir, name, AT_SYMLINK_FOLLOW) == 0;
}

static int staged_name(int dir, const char *name, int file) {
    struct stat named, temp;
    return !fstatat(dir, name, &named, AT_SYMLINK_NOFOLLOW) && !fstat(file, &temp) &&
           named.st_dev == temp.st_dev && named.st_ino == temp.st_ino;
}

enum lando_publication lando_publish_single_file(const struct lando_single_file *edit) {
    enum lando_publication result = LANDO_PUBLICATION_FAILED;
    int dir = edit->directory, linked = 0, file = -1;
    char temporary[64];
    struct statfs fs;
    int proc = open("/proc/self/fd", O_PATH | O_DIRECTORY | O_CLOEXEC);
    if (proc < 0) return result;
    if (fstatfs(proc, &fs) || fs.f_type != PROC_SUPER_MAGIC) goto done;
    file = openat(dir, ".", O_TMPFILE | O_WRONLY | O_CLOEXEC, edit->exists ? 0600 : edit->create_mode);
    if (file < 0) goto done;
    for (size_t offset = 0; offset < edit->length;) {
        ssize_t n = write(file, edit->body + offset, edit->length - offset);
        if (n < 0 && errno == EINTR) continue;
        if (n <= 0) goto done;
        offset += (size_t)n;
    }
    if (((edit->exists || edit->exact_create_mode) &&
         fchmod(file, edit->exists ? edit->mode : edit->create_mode)) || fsync(file)) goto done;
    enum lando_publication checked = edit->check(edit->context);
    if (checked != LANDO_PUBLICATION_SAVED) { result = checked; goto done; }
    if (edit->exists) {
        uint64_t nonce;
        if (getrandom(&nonce, sizeof(nonce), GRND_NONBLOCK) != sizeof(nonce)) goto done;
        snprintf(temporary, sizeof(temporary), ".config-edit-%016" PRIx64, nonce);
        if (!link_staged(proc, file, dir, temporary)) goto done;
        linked = 1;
        if (!staged_name(dir, temporary, file)) goto done;
    }
    if (linked) {
        checked = edit->check(edit->context);
        if (checked != LANDO_PUBLICATION_SAVED) { result = checked; goto done; }
        // Lando's lock coordinates its writers. As in the reference, an
        // external writer can still change the target between this check and rename.
        if (!staged_name(dir, temporary, file) || renameat(dir, temporary, dir, edit->name)) goto done;
        linked = 0;
    } else if (!link_staged(proc, file, dir, edit->name)) {
        if (errno == EEXIST) result = LANDO_PUBLICATION_CHANGED;
        goto done;
    }
    struct stat former;
    result = fsync(dir) == 0 && edit->settled(edit->context, file) &&
        (!edit->exists || (fstatat(dir, temporary, &former, AT_SYMLINK_NOFOLLOW) && errno == ENOENT))
        ? LANDO_PUBLICATION_SAVED : LANDO_PUBLICATION_UNCERTAIN;
done:
    if (linked && staged_name(dir, temporary, file)) unlinkat(dir, temporary, 0);
    if (file >= 0) close(file);
    close(proc);
    return result;
}
#endif
