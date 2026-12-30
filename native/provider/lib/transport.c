#include <curl/curl.h>
#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <stdint.h>
#include <string.h>
#include <sys/stat.h>
#include <sys/un.h>
#include <time.h>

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

// Values below HTTP status codes are shared with provider.read.
enum {
    TRANSPORT_ERROR = 0, CANCELLED = 1, TOO_LARGE = 2,
    TIMEOUT = 3, CANCEL_ERROR = 4, INVALID_REQUEST = 5,
    SOCKET_MISSING = 6, SOCKET_ACCESS = 7, SOCKET_REFUSED = 8, DEADLINE = 9
};

// Query this transfer only. Never infer the cause from a path check or error text.
static long connection_failure(CURL *easy) {
    long code = 0;
    if (curl_easy_getinfo(easy, CURLINFO_OS_ERRNO, &code) != CURLE_OK) return TRANSPORT_ERROR;
    switch (code) {
        case ENOENT: return SOCKET_MISSING;
        case EACCES:
        case EPERM: return SOCKET_ACCESS;
        case ECONNREFUSED: return SOCKET_REFUSED;
        case ETIMEDOUT: return TIMEOUT;
        default: return TRANSPORT_ERROR;
    }
}

static int cancellation_status(int fd) {
    if (fd == -1) return 0;
    struct pollfd stop = {.fd = fd, .events = POLLIN};
    int ready;
    do {
        ready = poll(&stop, 1, 0);
    } while (ready < 0 && errno == EINTR);
    if (ready < 0 || (stop.revents & (POLLNVAL | POLLERR))) return CANCEL_ERROR;
    return (stop.revents & (POLLIN | POLLHUP)) ? CANCELLED : 0;
}

// One clock for the logical GET and any negotiated retry. Zero is reserved
// for a failed clock read or the legacy per-attempt path.
uint64_t lando_provider_monotonic_ms(void) {
    struct timespec ts;
    if (clock_gettime(CLOCK_MONOTONIC, &ts) != 0) return 0;
    return (uint64_t)ts.tv_sec * 1000 + (uint64_t)ts.tv_nsec / 1000000 + 1;
}

// Blood replaces a closed stdin with /dev/null, which also polls readable.
static int validate_cancel(int fd) {
    if (fd == -1) return 0;
    struct stat st;
    int flags = fcntl(fd, F_GETFL);
    if (flags < 0 || (flags & O_ACCMODE) != O_RDONLY ||
        fstat(fd, &st) != 0 || !S_ISFIFO(st.st_mode)) return CANCEL_ERROR;
    return cancellation_status(fd);
}

static int budget_status(uint64_t deadline, long *wait_ms) {
    *wait_ms = 5000;
    if (!deadline) return 0;
    uint64_t now = lando_provider_monotonic_ms();
    if (!now) return INVALID_REQUEST;
    if (now >= deadline) return DEADLINE;
    if (deadline - now < 5000) *wait_ms = (long)(deadline - now);
    return 0;
}

uint64_t lando_provider_checkpoint(uint64_t deadline, int32_t cancel) {
    long wait_ms;
    int status = validate_cancel(cancel);
    return status ? status : budget_status(deadline, &wait_ms);
}

// Only return the final response's two version headers. Never truncate to a valid version.
static size_t version_header(CURL *easy, const char *name, uint8_t *out, size_t capacity) {
    struct curl_header *header;
    if (curl_easy_header(easy, name, 0, CURLH_HEADER, -1, &header) != CURLHE_OK) return 0;
    size_t length = strlen(header->value);
    if (length > capacity || header->amount != 1) {
        if (!capacity) return 0;
        out[0] = '?';
        return 1;
    }
    memcpy(out, header->value, length);
    return length;
}

// Keep even direct Transport calls within the three read-only route families.
// Restrict query bytes to application/x-www-form-urlencoded filter data.
static int supported_target(const char *target) {
    const char *route;
    if (strncmp(target, "/v1.43/", 7) == 0 || strncmp(target, "/v1.44/", 7) == 0) {
        route = target + 6;
        if (strcmp(route, "/info") == 0) return 1;
    } else if (strncmp(target, "/v6.0.0/", 8) == 0) {
        route = target + 7;
        if (strcmp(route, "/libpod/info") == 0) return 1;
    } else return 0;

    const char list[] = "/containers/json?all=true&filters=";
    if (strncmp(route, list, sizeof(list) - 1) == 0) {
        const char *query = route + sizeof(list) - 1;
        const char *allowed = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789%+*._-";
        return *query && !query[strspn(query, allowed)];
    }
    const char containers[] = "/containers/";
    if (strncmp(route, containers, sizeof(containers) - 1) != 0) return 0;
    const char *id = route + sizeof(containers) - 1;
    return strspn(id, "0123456789abcdef") == 64 && strcmp(id + 64, "/json") == 0;
}

// Only synchronous borrows. The caller never decodes a partial response.
uint64_t lando_provider_get_until(const uint8_t *path, size_t plen,
                            const uint8_t *target, size_t tlen, int32_t cancel, uint64_t deadline,
                            uint8_t *out, size_t capacity, uint64_t *length, size_t slots,
                            uint8_t *minimum, size_t min_capacity, uint8_t *maximum, size_t max_capacity) {
    char socket[sizeof(((struct sockaddr_un *)0)->sun_path)] = {0};
    char url[8192] = "http://localhost";
    size_t base = strlen(url);
    if (slots != 3) return TRANSPORT_ERROR;
    if (!plen || plen >= sizeof(socket) || path[0] != '/' ||
        memchr(path, 0, plen) || !tlen || tlen >= sizeof(url) - base ||
        target[0] != '/' || memchr(target, 0, tlen)) return INVALID_REQUEST;
    memcpy(socket, path, plen);
    memcpy(url + base, target, tlen);
    if (!supported_target(url + base)) return INVALID_REQUEST;
    long status = validate_cancel(cancel);
    if (status) return status;
    long wait_ms;
    status = budget_status(deadline, &wait_ms);
    if (status) return status;

    struct response body = {.bytes = out, .capacity = capacity};
    CURL *easy = curl_easy_init();
    CURLM *multi = curl_multi_init();
    int attached = 0;
    if (!easy || !multi) goto done;
#define SET(key, value) if (curl_easy_setopt(easy, CURLOPT_##key, value) != CURLE_OK) goto done
    SET(UNIX_SOCKET_PATH, socket);
    SET(PROXY, "");
    SET(URL, url);
    SET(NOSIGNAL, 1L);
    SET(TIMEOUT_MS, wait_ms);
    SET(WRITEFUNCTION, receive);
    SET(WRITEDATA, &body);
#undef SET
    if (curl_multi_add_handle(multi, easy) != CURLM_OK) goto done;
    attached = 1;
    for (;;) {
        if (deadline) {
            status = cancellation_status(cancel);
            if (status) goto done;
            status = budget_status(deadline, &wait_ms);
            if (status) goto done;
        }
        int active;
        if (curl_multi_perform(multi, &active) != CURLM_OK) goto done;
        if (!active) break;
        status = budget_status(deadline, &wait_ms);
        if (status) goto done;
        struct curl_waitfd fd = {.fd = cancel, .events = CURL_WAIT_POLLIN};
        if (curl_multi_poll(multi, &fd, cancel >= 0, (int)wait_ms, NULL) != CURLM_OK) goto done;
        status = cancellation_status(cancel);
        if (status) goto done;
    }
    if (deadline) {
        status = cancellation_status(cancel);
        if (status) goto done;
        status = budget_status(deadline, &wait_ms);
        if (status) goto done;
    }
    int remaining;
    CURLMsg *msg = curl_multi_info_read(multi, &remaining);
    if (!msg || msg->msg != CURLMSG_DONE) goto done;
    if (body.overflow) status = TOO_LARGE;
    else if (msg->data.result == CURLE_OPERATION_TIMEDOUT) status = deadline ? DEADLINE : TIMEOUT;
    else if (msg->data.result == CURLE_COULDNT_CONNECT) status = connection_failure(easy);
    else if (msg->data.result == CURLE_OK) {
        long http = 0;
        if (curl_easy_getinfo(easy, CURLINFO_RESPONSE_CODE, &http) != CURLE_OK || http < 100) goto done;
        status = http;
        length[0] = body.used;
        if (status == 400) {
            length[1] = version_header(easy, "Min-API-Version", minimum, min_capacity);
            length[2] = version_header(easy, "API-Version", maximum, max_capacity);
        }
    }
done:
    if (attached) curl_multi_remove_handle(multi, easy);
    if (easy) curl_easy_cleanup(easy);
    if (multi) curl_multi_cleanup(multi);
    return status;
}

// Keep the standalone ABI and its per-attempt timeout.
uint64_t lando_provider_get_v2(const uint8_t *path, size_t plen,
                            const uint8_t *target, size_t tlen, int32_t cancel,
                            uint8_t *out, size_t capacity, uint64_t *length, size_t slots,
                            uint8_t *minimum, size_t min_capacity, uint8_t *maximum, size_t max_capacity) {
    return lando_provider_get_until(path, plen, target, tlen, cancel, 0,
                                    out, capacity, length, slots, minimum, min_capacity, maximum, max_capacity);
}
