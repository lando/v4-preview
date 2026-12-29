#define _GNU_SOURCE
#ifdef NDEBUG
#error "document controls require assertions"
#endif
#include <assert.h>
#include <errno.h>
#include <fcntl.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>

uint64_t lando_raw_document_v1(const uint8_t *, size_t, uint8_t *, size_t);
ssize_t __real_read(int, void *, size_t);

enum fault { STABLE, EIO_READ, EARLY_EOF, SWAP, GROW };
static enum fault fault;
static unsigned reads;
static const char leaf[] = "config.yml";
static const char payload[] = "router: true\n";

ssize_t __wrap_read(int fd, void *out, size_t size) {
    if (++reads == 1) {
        switch (fault) {
        case EIO_READ:
            errno = EIO;
            return -1;
        case EARLY_EOF:
            assert(size > 1);
            return __real_read(fd, out, 1);
        case SWAP:
            assert(!rename(leaf, "old.yml"));
            assert(!rename("replacement.yml", leaf));
            break;
        case GROW:
            assert(!truncate(leaf, sizeof(payload)));
            break;
        case STABLE:
            break;
        }
    }
    if (fault == EARLY_EOF) return 0;
    return __real_read(fd, out, size);
}

static void put(const char *name) {
    int fd = open(name, O_WRONLY | O_CREAT | O_EXCL, 0600);
    assert(fd >= 0);
    assert(write(fd, payload, sizeof(payload) - 1) == sizeof(payload) - 1);
    assert(!close(fd));
}

static void check(const char *cwd, enum fault next, size_t expected, unsigned expected_reads) {
    uint8_t out[256];
    memset(out, 0xa5, sizeof(out));
    fault = next;
    reads = 0;
    assert(lando_raw_document_v1((const uint8_t *)cwd, strlen(cwd), out, sizeof(out)) == expected);
    assert(reads == expected_reads);
    assert(!memcmp(out, payload, expected));
    for (size_t i = expected; i < sizeof(out); ++i) assert(!out[i]);
}

int main(void) {
    char cwd[1025];
    char scratch[] = "/tmp/lando-document.XXXXXX";
    assert(getuid() && getgid());
    assert(mkdtemp(scratch) && !chdir(scratch) && getcwd(cwd, sizeof(cwd)));
    check(cwd, STABLE, 0, 0);
    assert(!mkfifo(leaf, 0600));
    check(cwd, STABLE, 0, 0);
    assert(!unlink(leaf));
    assert(!symlink("absent", leaf));
    check(cwd, STABLE, 0, 0);
    assert(!unlink(leaf));

    put(leaf);
    assert(!mkdir("config.d", 0700));
    check(cwd, STABLE, 0, 0);
    assert(!rmdir("config.d"));
    check(cwd, STABLE, sizeof(payload) - 1, 2);
    check(cwd, EIO_READ, 0, 1);
    check(cwd, EARLY_EOF, 0, 2);
    put("replacement.yml");
    check(cwd, SWAP, 0, 2);
    check(cwd, GROW, 0, 2);
    assert(!unlink(leaf));
    assert(!unlink("old.yml"));
    assert(!chdir("/") && !rmdir(scratch));
    puts("9 document controls passed");
    return 0;
}
