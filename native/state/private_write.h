#ifndef LANDO_STATE_PRIVATE_WRITE_H
#define LANDO_STATE_PRIVATE_WRITE_H
#include <stdint.h>

enum lando_write_access {
    LANDO_WRITE_PRIVATE, LANDO_WRITE_WORLD, LANDO_WRITE_SHARED, LANDO_WRITE_UNPROVEN
};

/* Pass the entry owner twice if only the owner's private group is admissible. */
uint32_t lando_state_write_access_v1(uint32_t mode, uint32_t gid, uint32_t owner, uint32_t caller);

#ifdef LANDO_TEST_PRIVATE_WRITE
uint32_t lando_state_write_access_fixture_v1(uint32_t mode, uint32_t gid, uint32_t owner, uint32_t caller,
                                           const char *keyed, const char *passwd, const char *group);
#endif
#endif
