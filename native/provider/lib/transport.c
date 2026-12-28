#include <curl/curl.h>
#include <errno.h>
#include <poll.h>
#include <stdint.h>
#include <string.h>
#include <sys/un.h>

struct response {
    uint8_t *bytes;
    size_t used, capacity;
    int overflow;
};

static size_t receive(char *data, size_t size, size_t count, void *ctx) {
    struct response *r = ctx;
    if (size && count > (r->capacity - r->used) / size) {
        r->overflow = 1;
        return 0;
    }
    size_t n = size * count;
    memcpy(r->bytes + r->used, data, n);
    r->used += n;
    return n;
}

static int cancelled(int fd) {
    if (fd < 0) return 0;
    struct pollfd stop = {.fd = fd, .events = POLLIN};
    int ready;
    do {
        ready = poll(&stop, 1, 0);
    } while (ready < 0 && errno == EINTR);
    return ready != 0;
}

// Only synchronous borrows. Return HTTP status, or 0 transport, 1 cancelled,
// 2 oversized, 3 timeout. The caller never decodes a partial response.
uint64_t lando_provider_get(const uint8_t *path, size_t plen,
                            const uint8_t *target, size_t tlen, int32_t cancel,
                            uint8_t *out, size_t capacity, uint64_t *length, size_t slots) {
    char socket[sizeof(((struct sockaddr_un *)0)->sun_path)] = {0};
    char url[8192] = "http://localhost";
    size_t base = strlen(url);
    if (slots != 1 || !plen || plen >= sizeof(socket) || path[0] != '/' ||
        memchr(path, 0, plen) || !tlen || tlen >= sizeof(url) - base ||
        target[0] != '/' || memchr(target, 0, tlen)) return 0;
    memcpy(socket, path, plen);
    memcpy(url + base, target, tlen);
    if (cancelled(cancel)) return 1;

    struct response body = {.bytes = out, .capacity = capacity};
    CURL *easy = curl_easy_init();
    CURLM *multi = curl_multi_init();
    long status = 0;
    int attached = 0;
    if (!easy || !multi) goto done;
#define SET(key, value) if (curl_easy_setopt(easy, CURLOPT_##key, value) != CURLE_OK) goto done
    SET(UNIX_SOCKET_PATH, socket);
    SET(PROXY, "");
    SET(URL, url);
    SET(NOSIGNAL, 1L);
    SET(TIMEOUT_MS, 5000L);
    SET(WRITEFUNCTION, receive);
    SET(WRITEDATA, &body);
#undef SET
    if (curl_multi_add_handle(multi, easy) != CURLM_OK) goto done;
    attached = 1;
    for (;;) {
        int active;
        if (curl_multi_perform(multi, &active) != CURLM_OK) goto done;
        if (!active) break;
        struct curl_waitfd fd = {.fd = cancel, .events = CURL_WAIT_POLLIN};
        if (curl_multi_poll(multi, &fd, cancel >= 0, 5000, NULL) != CURLM_OK) goto done;
        if (cancelled(cancel)) {
            status = 1;
            goto done;
        }
    }
    int remaining;
    CURLMsg *msg = curl_multi_info_read(multi, &remaining);
    if (!msg || msg->msg != CURLMSG_DONE) goto done;
    if (body.overflow) status = 2;
    else if (msg->data.result == CURLE_OPERATION_TIMEDOUT) status = 3;
    else if (msg->data.result == CURLE_OK) {
        curl_easy_getinfo(easy, CURLINFO_RESPONSE_CODE, &status);
        *length = body.used;
    }
done:
    if (attached) curl_multi_remove_handle(multi, easy);
    if (easy) curl_easy_cleanup(easy);
    if (multi) curl_multi_cleanup(multi);
    return status;
}
