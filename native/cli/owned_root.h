#ifndef LANDO_INTERNAL_OWNED_ROOT_H
#define LANDO_INTERNAL_OWNED_ROOT_H

/* Linux only. Callers retain their own protected-path and environment policy. */
#include <fcntl.h>
#include <limits.h>
#include <linux/magic.h>
#include <string.h>
#include <sys/stat.h>
#include <sys/vfs.h>
#include <unistd.h>
#include "../state/private_write.h"

static inline int lando_local_storage(int fd) {
    struct statfs fs;
    return !fstatfs(fd, &fs) &&
           (fs.f_type == TMPFS_MAGIC || fs.f_type == EXT4_SUPER_MAGIC ||
            fs.f_type == XFS_SUPER_MAGIC || fs.f_type == BTRFS_SUPER_MAGIC);
}

/* /tmp can have the same unmapped owner as / inside a user namespace. */
static inline int lando_system_tmp(int fd, const struct stat *entry,
                                   uid_t anchor_owner, uid_t owner) {
    if ((entry->st_mode & 07777) != 01777) return 0;
    if (entry->st_uid == 0) return 1;
    struct statfs fs;
    return entry->st_uid == anchor_owner && anchor_owner != owner &&
           !fstatfs(fd, &fs) && fs.f_type == TMPFS_MAGIC;
}

/* Another account must not be able to replace this entry. */
static inline int lando_owner_writes(const struct stat *entry) {
    return lando_state_write_access_v1(entry->st_mode, entry->st_gid, entry->st_uid, entry->st_uid) ==
           LANDO_WRITE_PRIVATE;
}

/* Pin an existing physical project directory. No creation or absence proof. */
static inline int lando_open_owned_project_dir(const char *path) {
    if (path[0] != '/' || !path[1]) return -1;
    const int flags = O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC;
    const uid_t owner = geteuid();
    int fd = open("/", O_PATH | flags);
    if (fd < 0) return -1;
    struct stat anchor, entry;
    if (fstat(fd, &anchor) || (anchor.st_mode & 0022)) goto fail;

    for (const char *p = path + 1;;) {
        size_t length = strcspn(p, "/");
        if (!length || length > NAME_MAX || (length == 1 && p[0] == '.') ||
            (length == 2 && p[0] == '.' && p[1] == '.')) goto fail;
        char name[NAME_MAX + 1];
        memcpy(name, p, length);
        name[length] = 0;
        int leaf = !p[length];
        int child = openat(fd, name, flags | (leaf ? O_RDONLY : O_PATH));
        if (child < 0) goto fail;
        close(fd);
        fd = child;
        if (fstat(fd, &entry)) goto fail;
        if (leaf) {
            if (entry.st_uid != owner || (!lando_owner_writes(&entry) && !(entry.st_mode & S_ISVTX)) ||
                !lando_local_storage(fd)) goto fail;
            return fd;
        }

        /* Inside a user namespace the system owner is whoever owns /. */
        int system = entry.st_uid == 0 || entry.st_uid == anchor.st_uid;
        int trusted = entry.st_uid == owner ? lando_owner_writes(&entry)
                                            : system && !(entry.st_mode & 0022);
        int system_tmp = p == path + 1 && !strcmp(name, "tmp") &&
                         lando_system_tmp(fd, &entry, anchor.st_uid, owner);
        if (!trusted && !system_tmp)
            goto fail;
        p += length + 1;
    }
fail:
    close(fd);
    return -1;
}

#endif
