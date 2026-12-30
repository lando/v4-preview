#include "private_write.h"
#include <assert.h>
#include <stddef.h>

int main(void) {
    const char *owner = "alex:x:1234:4321::/home/alex:/bin/sh\n";
    const char *peer = "alex:x:1234:4321::/home/alex:/bin/sh\n"
                       "pat:x:5678:4321::/home/pat:/bin/sh\n";
    const char *group = "alex:x:4321:alex\n";
    const char *duplicate = "alex:x:4321:\nalex:x:4321:alex,pat\n";

    assert(lando_state_write_access_fixture_v1(0775, 4321, 1234, 1234, owner, owner, group) ==
        LANDO_WRITE_PRIVATE);
    assert(lando_state_write_access_fixture_v1(0775, 4321, 1234, 1234, owner, peer, group) ==
        LANDO_WRITE_SHARED);
    assert(lando_state_write_access_fixture_v1(0775, 4321, 1234, 1234, owner, owner, duplicate) ==
        LANDO_WRITE_SHARED);
    assert(lando_state_write_access_fixture_v1(0775, 4321, 1234, 1234, owner, owner, "staff:x:99:\n") ==
        LANDO_WRITE_UNPROVEN);
    assert(lando_state_write_access_fixture_v1(0775, 4321, 1234, 1234, owner, "", group) ==
        LANDO_WRITE_UNPROVEN);
    assert(lando_state_write_access_fixture_v1(0775, 4321, 1234, 1234, owner, owner, NULL) ==
        LANDO_WRITE_UNPROVEN);
    assert(lando_state_write_access_fixture_v1(0775, 4321, 1234, 1234, owner, owner, "alex:x:4321:\npat:x") ==
        LANDO_WRITE_UNPROVEN);
    assert(lando_state_write_access_fixture_v1(0777, 4321, 1234, 1234, owner, owner, group) ==
        LANDO_WRITE_WORLD);
    assert(lando_state_write_access_fixture_v1(0755, 4321, 1234, 1234, NULL, NULL, NULL) ==
        LANDO_WRITE_PRIVATE);
}
