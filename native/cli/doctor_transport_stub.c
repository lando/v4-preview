// The root doctor route is Linux-only. Keep other native packages free of libcurl.
#include <stddef.h>
#include <stdint.h>

uint64_t lando_provider_get_v2(const uint8_t *path, size_t plen,
                            const uint8_t *target, size_t tlen, int32_t cancel,
                            uint8_t *out, size_t capacity, uint64_t *length, size_t slots,
                            uint8_t *minimum, size_t min_capacity,
                            uint8_t *maximum, size_t max_capacity) {
    (void)path; (void)plen; (void)target; (void)tlen; (void)cancel;
    (void)out; (void)capacity; (void)length; (void)slots;
    (void)minimum; (void)min_capacity; (void)maximum; (void)max_capacity;
    return 0;
}

uint64_t lando_provider_get_until(const uint8_t *path, size_t plen,
                               const uint8_t *target, size_t tlen, int32_t cancel, uint64_t deadline,
                               uint8_t *out, size_t capacity, uint64_t *length, size_t slots,
                               uint8_t *minimum, size_t min_capacity,
                               uint8_t *maximum, size_t max_capacity) {
    (void)deadline;
    return lando_provider_get_v2(path, plen, target, tlen, cancel, out, capacity,
                                 length, slots, minimum, min_capacity, maximum, max_capacity);
}

uint64_t lando_provider_monotonic_ms(void) { return 0; }

uint64_t lando_provider_checkpoint(uint64_t deadline, int32_t cancel) {
    (void)deadline;
    (void)cancel;
    return 3;
}
