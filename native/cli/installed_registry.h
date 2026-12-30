// Included by completion_lookup.c to share its pinned path primitives.
#ifdef LANDO_HANDLES
static int absent_entry(int dir, const char *name) {
    struct stat st;
    return fstatat(dir, name, &st, AT_SYMLINK_NOFOLLOW) && errno == ENOENT;
}

static void registry_receipt(uint8_t *out, const struct stat *st) {
    wire_u64(out, st->st_dev);
    wire_u64(out + 8, st->st_ino);
    wire_u64(out + 16, st->st_ctim.tv_sec);
    wire_u64(out + 24, st->st_ctim.tv_nsec);
    wire_u64(out + 32, st->st_mtim.tv_sec);
    wire_u64(out + 40, st->st_mtim.tv_nsec);
}

static int stop_only(int fd) {
    struct stat stop;
    return source_absent(fd, 0) && absent_entry(fd, ".lando.yml") &&
           !fstatat(fd, ".lando.stop", &stop, AT_SYMLINK_NOFOLLOW) &&
           S_ISREG(stop.st_mode) && stop.st_uid == geteuid() &&
           !(stop.st_mode & 022) && stop.st_nlink == 1 && stop.st_size == 0;
}

// Registry package paths are synthesized from validated SDK components.
// Recheck the lexical boundary here before passing them to openat2.
static int package_tail(const uint8_t *s, size_t n) {
    if (!s || n < 10 || n > 129 || s[0] != '@') return 0;
    unsigned slashes = 0;
    for (size_t i = 1; i < n; i++) {
        uint8_t c = s[i];
        if (c == '/') {
            if (++slashes > 2 || i == 1 || s[i-1] == '/' || i+1 == n) return 0;
        } else if (!((c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') ||
                     c == '-' || (c == '.' && slashes == 2))) return 0;
    }
    return slashes == 2 && s[n-1] != '.' && !memmem(s, n, "..", 2);
}
#endif

uint64_t lando_installed_read_v1(uint64_t mode, const uint8_t *root, size_t len,
                               const uint8_t *tail, size_t n, uint8_t *out, size_t cap) {
#ifdef LANDO_HANDLES
    enum { receipt = 48, header = 6 * receipt };
    int chain[6], depth = 0, result = 0, app_dir = -1;
    struct stat app_before;
    struct stat before[6], now;
    char relative[160];
    const char *names[6];
    size_t bytes = 0;
    char cwd[4096];
    if (!out || cap < header || !root || len > 504 || mode > 5) return 0;
    memset(out, 0, header);
    if (mode == 1 || mode == 4) {
        if (!package_tail(tail, n)) return 0;
    } else if (n) return 0;
    chain[0] = walk(root, len, 0);
    if (chain[0] < 0) return 0;
    depth = 1;
    if (!source_dir(chain[0], &before[0])) goto done;
    if (mode == 2 || mode == 5) {
        if (!getcwd(cwd, sizeof(cwd)) || strlen(cwd) != len || memcmp(cwd, root, len) ||
            !cwd_matches(cwd, &before[0])) goto done;
    }
    if (mode == 2) {
        if (!stop_only(chain[0])) goto done;
    } else if (mode == 3) {
        if (!absent_entry(chain[0], "config.yml") || !absent_entry(chain[0], "config.d") ||
            !absent_entry(chain[0], "global.config.yml")) goto done;
    } else {
        if (mode == 1 || mode == 4) {
            const char *leaf = mode == 1 ? "package.json" : "index.js";
            snprintf(relative, sizeof(relative), "plugins/%.*s/%s", (int)n, (const char *)tail, leaf);
        }
        else if (mode == 5) {
            if (!source_layers_absent(chain[0], 0, 1) ||
                !absent_entry(chain[0], ".lando.stop")) goto done;
            app_dir = lando_pin(chain[0], ".lando");
            if (app_dir < 0 ? errno != ENOENT :
                !source_dir(app_dir, &app_before) || !absent_entry(app_dir, "scripts")) goto done;
            strcpy(relative, ".lando.yml");
        } else strcpy(relative, "plugins/registry.json");
        for (char *part = relative; part;) {
            char *next = strchr(part, '/');
            if (next) *next++ = 0;
            if (depth == 6) goto done;
            int child = lando_pin(chain[depth-1], part);
            if (child < 0) {
                if (mode == 0 && errno == ENOENT) break;
                goto done;
            }
            names[depth] = part;
            chain[depth++] = child;
            struct stat *st = &before[depth-1];
            if (next) {
                if (!source_dir(child, st)) goto done;
            } else {
                size_t limit = mode == 0 ? 32768 : mode == 5 ? 1024 : 16384;
                if (fstat(child, st) || !S_ISREG(st->st_mode) || st->st_uid != geteuid() ||
                    st->st_nlink != 1 || (st->st_mode & 022) || st->st_size <= 0 ||
                    (uint64_t)st->st_size > limit || (uint64_t)st->st_size > cap - header ||
                    !lando_read_pin(child, out + header, st->st_size, st)) goto done;
                bytes = st->st_size;
            }
            part = next;
        }
    }
    for (int i = 0; i < depth; i++) {
        int fd = i ? lando_pin(chain[i-1], names[i]) : walk(root, len, 0);
        int same = fd >= 0 && !fstat(fd, &now) && lando_equal(&before[i], &now);
        if (fd >= 0) close(fd);
        if (!same) goto done;
        registry_receipt(out + i * receipt, &before[i]);
    }
    if (mode == 5) {
        if (!source_layers_absent(chain[0], 0, 1) || !absent_entry(chain[0], ".lando.stop"))
            goto done;
        if (app_dir < 0) {
            if (!absent_entry(chain[0], ".lando")) goto done;
        } else {
            int again = lando_pin(chain[0], ".lando");
            int same = again >= 0 && source_dir(again, &now) &&
                       lando_equal(&app_before, &now) && absent_entry(again, "scripts");
            if (again >= 0) close(again);
            if (!same) goto done;
            registry_receipt(out + 2 * receipt, &app_before);
        }
    }
    result = header + bytes;
done:
    if (app_dir >= 0) close(app_dir);
    while (depth) close(chain[--depth]);
    return result;
#else
    (void)mode; (void)root; (void)len; (void)tail; (void)n; (void)out; (void)cap;
    return 0;
#endif
}
