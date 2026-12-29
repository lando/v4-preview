#ifndef LANDO_INSTALLATION_ABSENT_H
#define LANDO_INSTALLATION_ABSENT_H

#include <stdint.h>
#include <stddef.h>

// Trusted host loans these immutable bindings until finish. The authority
// covers the named child and, for conf, disclosure of its config.yml path.
typedef struct {
    int fd;
    uint64_t device, inode;
    const char *parent, *leaf;
} InstallationAnchor;

typedef struct { const uint8_t *data; size_t length; } RootClaim;
typedef struct AbsentScan AbsentScan;

// Slots are data, conf, cache, plugins. Only a successful start AND finish
// establish absence. NULL or zero is unknown. No caller-supplied lookup path.
AbsentScan *installation_begin(const InstallationAnchor anchors[4], const RootClaim claims[4]);
int installation_finish(AbsentScan *scan);
#endif
