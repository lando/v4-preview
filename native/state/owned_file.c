#define _GNU_SOURCE
#include <stdint.h>
#include "single_file.h"

struct directory_stamp {
    uint64_t dev, inode;
    uint32_t mode, gid;
};

#if defined(__linux__)
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>

struct owned_edit {
    int directory;
    const char *name;
    const struct directory_stamp *stamp;
    struct stat target;
    int exists;
    // The bytes the caller read, when it asks to replace exactly those.
    const uint8_t *expected;
    size_t expected_size;
};

static int leaf_name(char out[NAME_MAX + 1], const uint8_t *name, size_t length) {
    if (!length || length > NAME_MAX || memchr(name, 0, length) ||
        memchr(name, '/', length) || memchr(name, '\\', length)) return 0;
    memcpy(out, name, length);
    out[length] = 0;
    return strcmp(out, ".") && strcmp(out, "..");
}

static int matches_stamp(int fd, const struct directory_stamp *stamp) {
    struct stat st;
    return !fstat(fd, &st) && S_ISDIR(st.st_mode) && st.st_uid == geteuid() &&
        (uint64_t)st.st_dev == stamp->dev && (uint64_t)st.st_ino == stamp->inode &&
        (st.st_mode & 07777) == stamp->mode && st.st_gid == stamp->gid;
}

static int same_target(const struct stat *a, const struct stat *b) {
    return a->st_dev == b->st_dev && a->st_ino == b->st_ino &&
        a->st_mode == b->st_mode && a->st_uid == b->st_uid && a->st_gid == b->st_gid &&
        a->st_ctim.tv_sec == b->st_ctim.tv_sec && a->st_ctim.tv_nsec == b->st_ctim.tv_nsec;
}

static int holds_expected(const struct owned_edit *edit) {
    if (!edit->expected || !edit->exists) return 1;
    int fd = openat(edit->directory, edit->name, O_RDONLY | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC);
    if (fd < 0) return 0;
    struct stat opened;
    uint8_t chunk[4096];
    size_t offset = 0;
    ssize_t count = -1;
    if (!fstat(fd, &opened) && same_target(&edit->target, &opened)) {
        while ((count = read(fd, chunk, sizeof(chunk))) > 0) {
            if ((size_t)count > edit->expected_size - offset ||
                memcmp(chunk, edit->expected + offset, (size_t)count)) break;
            offset += (size_t)count;
        }
    }
    close(fd);
    return count == 0 && offset == edit->expected_size;
}

static enum lando_publication still_owned(void *context) {
    const struct owned_edit *edit = context;
    struct stat now;
    if (!holds_expected(edit)) return LANDO_PUBLICATION_CHANGED;
    int current = fstatat(edit->directory, edit->name, &now, AT_SYMLINK_NOFOLLOW);
    int unchanged = edit->exists ? (!current && same_target(&edit->target, &now)) : (current && errno == ENOENT);
    return unchanged && matches_stamp(edit->directory, edit->stamp)
        ? LANDO_PUBLICATION_SAVED : LANDO_PUBLICATION_CHANGED;
}

static int named_staged(void *context, int fd) {
    const struct owned_edit *edit = context;
    struct stat named, staged;
    return !fstat(fd, &staged) && !fstatat(edit->directory, edit->name, &named, AT_SYMLINK_NOFOLLOW) &&
        same_target(&staged, &named);
}

static int32_t publish(struct owned_edit edit, const uint8_t *name, size_t length,
        const uint8_t *body, size_t size, uint32_t mode, int must_exist) {
    int dir = edit.directory;
    char leaf[NAME_MAX + 1];
    if (!leaf_name(leaf, name, length) || !matches_stamp(dir, edit.stamp))
        return LANDO_PUBLICATION_CHANGED;
    edit.name = leaf;
    edit.exists = fstatat(dir, leaf, &edit.target, AT_SYMLINK_NOFOLLOW) == 0;
    if (edit.exists ? !S_ISREG(edit.target.st_mode) : errno != ENOENT)
        return LANDO_PUBLICATION_CHANGED;
    if (must_exist >= 0 && edit.exists != must_exist) return LANDO_PUBLICATION_CHANGED;
    struct lando_single_file request = {
        .directory = dir, .name = leaf, .body = body, .length = size, .exists = edit.exists,
        .mode = mode == UINT32_MAX ? edit.target.st_mode & 0777 : mode,
        .create_mode = mode == UINT32_MAX ? 0644 : mode,
        .context = &edit, .check = still_owned, .settled = named_staged,
    };
    return lando_publish_single_file(&request);
}

int32_t lando_state_publish_owned_v1(int32_t dir, const struct directory_stamp *stamp,
        const uint8_t *name, size_t length, const uint8_t *body, size_t size, uint32_t mode) {
    struct owned_edit edit = {.directory = dir, .stamp = stamp};
    return publish(edit, name, length, body, size, mode, -1);
}

// Keeps the mode of the file it replaces and creates 0644.
int32_t lando_state_replace_owned_v1(int32_t dir, const struct directory_stamp *stamp,
        const uint8_t *name, size_t length, const uint8_t *body, size_t size,
        const uint8_t *expected, size_t expected_size, uint32_t exists) {
    static const uint8_t none;
    struct owned_edit edit = {.directory = dir, .stamp = stamp,
        .expected = expected_size ? expected : &none, .expected_size = expected_size};
    return publish(edit, name, length, body, size, UINT32_MAX, exists != 0);
}

int32_t lando_state_remove_owned_v1(int32_t dir, const struct directory_stamp *stamp,
        const uint8_t *name, size_t length) {
    char leaf[NAME_MAX + 1];
    if (!leaf_name(leaf, name, length) || !matches_stamp(dir, stamp)) return -1;
    if (unlinkat(dir, leaf, 0) == 0) return 1;
    return errno == ENOENT ? 0 : -1;
}
#else
int32_t lando_state_publish_owned_v1(int32_t dir, const struct directory_stamp *stamp,
        const uint8_t *name, size_t length, const uint8_t *body, size_t size, uint32_t mode) {
    (void)dir; (void)stamp; (void)name; (void)length; (void)body; (void)size; (void)mode;
    return LANDO_PUBLICATION_FAILED;
}
int32_t lando_state_replace_owned_v1(int32_t dir, const struct directory_stamp *stamp,
        const uint8_t *name, size_t length, const uint8_t *body, size_t size,
        const uint8_t *expected, size_t expected_size, uint32_t exists) {
    (void)dir; (void)stamp; (void)name; (void)length; (void)body; (void)size;
    (void)expected; (void)expected_size; (void)exists;
    return LANDO_PUBLICATION_FAILED;
}
int32_t lando_state_remove_owned_v1(int32_t dir, const struct directory_stamp *stamp,
        const uint8_t *name, size_t length) {
    (void)dir; (void)stamp; (void)name; (void)length;
    return -1;
}
#endif
