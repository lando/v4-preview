#ifndef LANDO_PROVIDER_FRAMING_H
#define LANDO_PROVIDER_FRAMING_H

#include <stddef.h>
#include <stdint.h>
#include "llhttp.h"

/* One frame per GET. Keep it at a stable address through the last feed. */
struct frame {
    size_t used;
    char low[33], high[33];

    llhttp_t parser;
    uint8_t *out;
    size_t capacity, wire;
    char field[18], value[33];
    size_t protocol_len, field_len, value_len;
    int transfer, result;
};

void frame_init(struct frame *f, uint8_t *out, size_t capacity);
/* n == 0 signals EOF. Only -1 requests more bytes. 0 = invalid, 2 = too
 * large. Only a final HTTP status (200..599) publishes the output. */
int frame_feed(struct frame *f, const char *data, size_t n);

#endif
