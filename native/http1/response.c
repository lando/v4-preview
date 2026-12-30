#include "llhttp.h"
#include <stdlib.h>
#include <string.h>

/* One response, optionally preceded by informational messages. Never keep
 * pointers into a caller's buffers across feed calls. */
typedef struct {
    llhttp_t parser;
    char head[65536];
    size_t used, protocol, written, capacity, framing;
    unsigned char *body;
    uint16_t status;
    int connect, done;
} response;

static int protocol(llhttp_t *p, const char *src, size_t n) {
    response *r = p->data;
    if (n > 4 - r->protocol || memcmp("HTTP" + r->protocol, src, n)) return HPE_USER;
    r->protocol += n;
    return 0;
}

static int field(llhttp_t *p, const char *src, size_t n) {
    response *r = p->data;
    if (p->flags & F_TRAILING) return 0;
    if (n > sizeof r->head - r->used) return HPE_USER;
    memcpy(r->head + r->used, src, n);
    r->used += n;
    return 0;
}

static int separator(llhttp_t *p) { return field(p, "\n", 1); }

static int headers(llhttp_t *p) {
    response *r = p->data;
    int status = p->status_code;
    if (r->protocol != 4 || p->http_major != 1 || p->http_minor > 1 ||
        status < 100 || status == 101 || status > 599) return -1;
    r->protocol = 0;
    if ((status < 200 || status == 204) && p->flags & (F_CONTENT_LENGTH | F_TRANSFER_ENCODING))
        return -1;
    if (status < 200) {
        r->used = 0;
        return 1;
    }
    if ((p->flags & F_TRANSFER_ENCODING) && (!(p->flags & F_CHUNKED) || !p->http_minor))
        return -1;
    r->status = (uint16_t)status;
    return r->connect || status == 204 || status == 304;
}

static int body(llhttp_t *p, const char *src, size_t n) {
    response *r = p->data;
    if (n > r->capacity - r->written) return HPE_USER;
    memcpy(r->body + r->written, src, n);
    r->written += n;
    return 0;
}

static int complete(llhttp_t *p) {
    response *r = p->data;
    if (!r->status) return 0;
    r->done = 1;
    return HPE_PAUSED;
}

response *lando_http1_open(int connect) {
    static const llhttp_settings_t settings = {
        .on_protocol = protocol,
        .on_header_field = field, .on_header_field_complete = separator,
        .on_header_value = field, .on_header_value_complete = separator,
        .on_headers_complete = headers, .on_body = body, .on_message_complete = complete,
    };
    response *r = calloc(1, sizeof *r);
    if (!r) return NULL;
    llhttp_init(&r->parser, HTTP_RESPONSE, &settings);
    r->parser.data = r;
    r->connect = connect;
    return r;
}

void lando_http1_free(response *r) { free(r); }
uint16_t lando_http1_status(response *r) { return r->status; }
int lando_http1_done(response *r) { return r->done; }

int lando_http1_headers(response *r, unsigned char *dst, size_t cap) {
    if (r->used > cap || !r->status) return -1;
    memcpy(dst, r->head, r->used);
    return (int)r->used;
}

int lando_http1_feed(response *r, const char *src, size_t n, unsigned char *dst, size_t cap) {
    if (r->done || n > cap || n > 65536) return -1;
    r->body = dst;
    r->capacity = cap;
    r->written = 0;
    llhttp_errno_t rc = n ? llhttp_execute(&r->parser, src, n) : llhttp_finish(&r->parser);
    r->body = NULL;
    if (rc != HPE_OK && !(rc == HPE_PAUSED && r->done)) return -1;
    if (!n && !r->done) return -1;
    if (n && r->done && llhttp_get_error_pos(&r->parser) != src + n) return -1;
    /* Bound unfinished framing, including status lines and chunk extensions. */
    r->framing = r->written ? 0 : r->framing + n;
    if (r->framing > sizeof r->head) return -1;
    return (int)r->written;
}
