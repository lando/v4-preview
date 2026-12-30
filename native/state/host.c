// Narrow host adapter private to state: owner proof for a held file descriptor
// and per-thread app-lock reentry tracking for same-process nesting.
#include <stdint.h>
#include <stddef.h>
#if defined(_MSC_VER)
#define LANDO_STATE_TLS __declspec(thread)
#else
#define LANDO_STATE_TLS _Thread_local
#endif

#if defined(_WIN32)
int64_t lando_state_fd_owner_v1(int32_t fd) { (void)fd; return 0; }
int64_t lando_state_consent_owner_v1(int32_t fd) { (void)fd; return -1; }
int64_t lando_state_consent_mode_v1(int32_t fd) { (void)fd; return -1; }
int64_t lando_state_managed_mode_v1(int32_t fd, uint32_t mode) { (void)fd; (void)mode; return -1; }
int64_t lando_state_account_v1(unsigned char *out, size_t cap) { (void)out; (void)cap; return -1; }
#else
#include <pwd.h>
#include <stdio.h>
#include <sys/stat.h>
#include <unistd.h>
int64_t lando_state_fd_owner_v1(int32_t fd) {
    struct stat st;
    if (fstat(fd, &st) != 0) return -1;
    if (st.st_uid != geteuid()) return -2;
    return 0;
}
int64_t lando_state_consent_owner_v1(int32_t fd) {
    return lando_state_fd_owner_v1(fd);
}
int64_t lando_state_consent_mode_v1(int32_t fd) {
    return fchmod(fd, 0600);
}
int64_t lando_state_managed_mode_v1(int32_t fd, uint32_t mode) {
    return fchmod(fd, mode);
}
// The system's record of the current user as "name\0home\0uid\0gid", or -1.
int64_t lando_state_account_v1(unsigned char *out, size_t cap) {
    char data[16384];
    struct passwd entry, *found = NULL;
    if (getpwuid_r(geteuid(), &entry, data, sizeof data, &found) != 0 || found == NULL) return -1;
    int count = snprintf((char *)out, cap, "%s%c%s%c%lu%c%lu", found->pw_name, 0, found->pw_dir, 0,
        (unsigned long)found->pw_uid, 0, (unsigned long)found->pw_gid);
    return count < 0 || (size_t)count >= cap ? -1 : count;
}
#endif

#define LANDO_STATE_HELD_KEYS 64
static LANDO_STATE_TLS uint64_t lando_state_held_keys[LANDO_STATE_HELD_KEYS];
static LANDO_STATE_TLS int32_t lando_state_held_count;

static uint64_t lando_state_key_hash(const unsigned char *key, size_t len) {
    uint64_t hash = 1469598103934665603ULL;
    for (size_t i = 0; i < len; i++) {
        hash ^= (uint64_t)key[i];
        hash *= 1099511628211ULL;
    }
    return hash;
}

int32_t lando_state_app_lock_enter_v1(const unsigned char *key, size_t len) {
    uint64_t hash = lando_state_key_hash(key, len);
    for (int32_t i = 0; i < lando_state_held_count; i++) {
        if (lando_state_held_keys[i] == hash) return 0;
    }
    if (lando_state_held_count >= LANDO_STATE_HELD_KEYS) return -1;
    lando_state_held_keys[lando_state_held_count++] = hash;
    return 1;
}

void lando_state_app_lock_leave_v1(const unsigned char *key, size_t len) {
    uint64_t hash = lando_state_key_hash(key, len);
    for (int32_t i = 0; i < lando_state_held_count; i++) {
        if (lando_state_held_keys[i] == hash) {
            lando_state_held_keys[i] = lando_state_held_keys[--lando_state_held_count];
            return;
        }
    }
}
