#include "framing.h"
#include <string.h>

enum { BODY_LIMIT = 4 * 1024 * 1024, FRAMING_LIMIT = 64 * 1024 };

/* Saturate at size so a longer name never matches a truncated prefix. */
static void append(char *dest, size_t size, size_t *used, const char *src, size_t n) {
    if (n >= size - *used) {
        *used = size;
        return;
    }
    memcpy(dest + *used, src, n);
    *used += n;
    dest[*used] = 0;
}

/* The response parser also recognizes RTSP and ICE. */
static int protocol(llhttp_t *p, const char *s, size_t n) {
    struct frame *f = p->data;
    if (n > 4 - f->protocol_len || memcmp(&"HTTP"[f->protocol_len], s, n))
        return HPE_USER;
    f->protocol_len += n;
    return 0;
}

static int field(llhttp_t *p, const char *s, size_t n) {
    struct frame *f = p->data;
    append(f->field, sizeof f->field, &f->field_len, s, n);
    return 0;
}

static int value(llhttp_t *p, const char *s, size_t n) {
    struct frame *f = p->data;
    append(f->value, sizeof f->value, &f->value_len, s, n);
    return 0;
}

static void lowercase(char *s) {
    for (; *s; ++s) {
        if (*s >= 'A' && *s <= 'Z') *s += 'a' - 'A';
    }
}

static int header(llhttp_t *p) {
    struct frame *f = p->data;
    if (!(p->flags & F_TRAILING) && f->field_len < sizeof f->field) {
        lowercase(f->field);
        size_t n = f->value_len;
        if (n < sizeof f->value) {
            while (n && (f->value[n - 1] == ' ' || f->value[n - 1] == '\t')) --n;
            f->value[n] = 0;
        }
        if (!strcmp(f->field, "transfer-encoding")) {
            if (f->transfer || n >= sizeof f->value) return -1;
            lowercase(f->value);
            if (strcmp(f->value, "chunked")) return -1;
            f->transfer = 1;
        } else if (p->status_code >= 200) {
            char *dest = NULL;
            if (!strcmp(f->field, "min-api-version")) dest = f->low;
            if (!strcmp(f->field, "api-version")) dest = f->high;
            if (dest) {
                if (*dest || !n || n >= sizeof f->value) memcpy(dest, "?", 2);
                else memcpy(dest, f->value, n + 1);
            }
        }
    }
    f->field_len = f->value_len = 0;
    return 0;
}

static int headers(llhttp_t *p) {
    struct frame *f = p->data;
    int status = p->status_code;
    if (f->protocol_len != 4 || p->http_major != 1 || p->http_minor > 1 ||
        status < 100 || status == 101 || status > 599) return -1;
    f->protocol_len = 0;
    if (status < 200 || status == 204) {
        if (p->flags & (F_CONTENT_LENGTH | F_TRANSFER_ENCODING)) return -1;
        return 1;
    }
    if (status == 304) return 1;
    if (f->transfer && (!(p->flags & F_CHUNKED) || !p->http_minor)) return -1;
    if ((p->flags & F_CONTENT_LENGTH) && p->content_length > f->capacity) {
        f->result = 2;
        return -1;
    }
    return 0;
}

static int chunk_header(llhttp_t *p) {
    struct frame *f = p->data;
    if (p->content_length > f->capacity - f->used) {
        f->result = 2;
        return -1;
    }
    return 0;
}

static int body(llhttp_t *p, const char *s, size_t n) {
    struct frame *f = p->data;
    if (n > f->capacity - f->used) {
        f->result = 2;
        return HPE_USER;
    }
    if (n) memcpy(f->out + f->used, s, n);
    f->used += n;
    return 0;
}

static int complete(llhttp_t *p) {
    if (p->status_code < 200) return 0;
    return HPE_PAUSED;
}

void frame_init(struct frame *f, uint8_t *out, size_t capacity) {
    static const llhttp_settings_t settings = {
        .on_protocol = protocol, .on_chunk_header = chunk_header,
        .on_header_field = field, .on_header_value = value,
        .on_header_value_complete = header, .on_headers_complete = headers,
        .on_body = body, .on_message_complete = complete,
    };
    memset(f, 0, sizeof *f);
    f->out = out;
    f->capacity = capacity < BODY_LIMIT ? capacity : BODY_LIMIT;
    f->result = -1;
    llhttp_init(&f->parser, HTTP_RESPONSE, &settings);
    f->parser.data = f;
}

int frame_feed(struct frame *f, const char *data, size_t n) {
    if (f->result != -1) return f->result;
    if (n > f->capacity + FRAMING_LIMIT - f->wire) return f->result = 2;
    f->wire += n;
    llhttp_t *p = &f->parser;
    llhttp_errno_t err = n ? llhttp_execute(p, data, n) : llhttp_finish(p);
    if (f->result == 2 || f->wire - f->used > FRAMING_LIMIT) return f->result = 2;
    /* One final response only. A pause leaves any surplus bytes unconsumed. */
    if (err == HPE_PAUSED && (!n || llhttp_get_error_pos(p) == data + n))
        return f->result = p->status_code;
    if (err != HPE_OK || !n) return f->result = 0;
    return -1;
}
