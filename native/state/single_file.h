#ifndef LANDO_STATE_SINGLE_FILE_H
#define LANDO_STATE_SINGLE_FILE_H

#include <stddef.h>
#include <stdint.h>

enum lando_publication {
    LANDO_PUBLICATION_FAILED,
    LANDO_PUBLICATION_SAVED,
    LANDO_PUBLICATION_UNCERTAIN,
    LANDO_PUBLICATION_CHANGED,
};

struct lando_single_file {
    int directory;
    const char *name;
    const uint8_t *body;
    size_t length;
    unsigned mode;
    unsigned create_mode;
    int exact_create_mode;
    int exists;
    void *context;
    enum lando_publication (*check)(void *context);
    int (*settled)(void *context, int staged);
};

enum lando_publication lando_publish_single_file(const struct lando_single_file *write);

#endif
