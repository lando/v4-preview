// Portable parser checks. No sockets, pipe handles, or transport calls.
#include "framing.h"
#include <assert.h>
#include <string.h>

#define OK "HTTP/1.1 200 OK\r\n"
#define CHUNK "Transfer-Encoding: chunked\r\n"
#define BAD "HTTP/1.1 400 Bad Request\r\n"
#define LEN "Content-Length: 3\r\n"

static void fragments(const char *wire, int status, const char *body,
                      const char *low, const char *high) {
    size_t count = strlen(wire);
    for (size_t width = 1; width <= count; ++width) {
        uint8_t storage[4] = {0};
        struct frame frame;
        frame_init(&frame, storage, 3);
        int result = -1;
        for (size_t offset = 0; offset < count && result < 0; offset += width) {
            size_t n = count - offset;
            result = frame_feed(&frame, wire + offset, n < width ? n : width);
        }
        if (result < 0) result = frame_feed(&frame, "", 0);
        assert(result == status && storage[3] == 0);
        if (status >= 200) {
            assert(frame.used == strlen(body) && !memcmp(storage, body, frame.used));
            assert(!strcmp(frame.low, low) && !strcmp(frame.high, high));
        }
    }
}

int main(void) {
    fragments(OK LEN "\r\nabc", 200, "abc", "", "");
    fragments("HTTP/1.0 200 OK\r\n\r\nabc", 200, "abc", "", "");
    fragments("HTTP/1.1 204 Empty\r\n\r\n", 204, "", "", "");
    fragments("HTTP/1.1 103 Early Hints\r\nAPI-Version: 1.40\r\n\r\n"
              BAD CHUNK "min-API-version: 1.44\r\nAPI-VERSION: 1.45\r\n\r\n"
              "1\r\na\r\n2\r\nbc\r\n0\r\nAPI-Version: 9.99\r\n\r\n",
              400, "abc", "1.44", "1.45");
    fragments(BAD "API-Version: 1.44\r\nAPI-Version: 1.44\r\n"
              "Min-API-Version: 123456789012345678901234567890123\r\n\r\n", 400, "", "?", "?");
    const char *invalid[] = {
        OK LEN "\r\nab", OK LEN LEN "\r\nabc", OK CHUNK LEN "\r\nabc",
        OK CHUNK "\r\n1\r\na\r\n", OK CHUNK "\r\ng\r\n", OK "Transfer-Encoding: gzip\r\n\r\n",
        "HTTP/1.1 101 Switching Protocols\r\n\r\n", "HTTP/1.1 100 Continue\r\n\r\n",
        "RTSP/1.0 200 OK\r\n\r\n", "HTTP/2.0 200 OK\r\n\r\n", "HTTP/1.1 200",
    };
    for (size_t i = 0; i < sizeof invalid / sizeof *invalid; ++i)
        fragments(invalid[i], 0, "", "", "");
    fragments(OK "\r\nabcd", 2, "", "", "");
    fragments(OK CHUNK "\r\n4\r\n", 2, "", "", "");
    fragments(OK "Content-Length: 4\r\n\r\n", 2, "", "", "");

    static uint8_t full[4194305];
    struct frame f;
    frame_init(&f, full, sizeof full);
    const char *header = OK "Content-Length: 4194304\r\n\r\n";
    assert(frame_feed(&f, header, strlen(header)) == -1);
    char chunk[4096];
    memset(chunk, 'a', sizeof chunk);
    for (int i = 0; i < 1024; ++i)
        assert(frame_feed(&f, chunk, sizeof chunk) == (i == 1023 ? 200 : -1));
    assert(f.used == 4194304 && !full[f.used]);
    frame_init(&f, full, sizeof full);
    header = OK "X-Fill: ";
    assert(frame_feed(&f, header, strlen(header)) == -1);
    for (int i = 0; i < 16; ++i)
        assert(frame_feed(&f, chunk, sizeof chunk) == (i == 15 ? 2 : -1));
    return 0;
}
