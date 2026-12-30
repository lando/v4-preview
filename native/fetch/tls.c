#include <stdlib.h>
#include <string.h>
#include "mbedtls/ssl.h"
#include "psa/crypto.h"
#include "crypto_lock.h"

/* PSA has process-wide key slots. Serialize library calls, never network I/O.
 * Use the same boundary on platforms without pthreads. */
#ifdef _WIN32
#include <windows.h>
static SRWLOCK lock = SRWLOCK_INIT;
void enter(void) { AcquireSRWLockExclusive(&lock); }
void leave(void) { ReleaseSRWLockExclusive(&lock); }
#else
#include <pthread.h>
static pthread_mutex_t lock = PTHREAD_MUTEX_INITIALIZER;
void enter(void) { pthread_mutex_lock(&lock); }
void leave(void) { pthread_mutex_unlock(&lock); }
#endif

typedef struct denied {
    struct denied *next;
    size_t len;
    unsigned char der[];
} denied;

typedef struct {
    mbedtls_ssl_context ssl;
    mbedtls_ssl_config config;
    mbedtls_x509_crt roots;
    mbedtls_x509_crl crls;
    denied *deny;
    unsigned char in[32768], out[32768];
    size_t offset, available, pending;
    int probe;
} session;

static int receive(void *ctx, unsigned char *buf, size_t len) {
    session *s = ctx;
    if (!s->available) return MBEDTLS_ERR_SSL_WANT_READ;
    if (len > s->available) len = s->available;
    memcpy(buf, s->in + s->offset, len);
    s->offset += len;
    s->available -= len;
    return (int)len;
}

static int send_record(void *ctx, const unsigned char *buf, size_t len) {
    session *s = ctx;
    if (s->pending) return MBEDTLS_ERR_SSL_WANT_WRITE;
    if (len > sizeof s->out) return MBEDTLS_ERR_SSL_INTERNAL_ERROR;
    memcpy(s->out, buf, len);
    s->pending = len;
    return (int)len;
}

static int check_denied(void *ctx, mbedtls_x509_crt *crt, int depth, uint32_t *flags) {
    (void)depth;
    for (denied *d = ((session *)ctx)->deny; d; d = d->next)
        if (d->len == crt->raw.len && !memcmp(d->der, crt->raw.p, d->len))
            *flags |= MBEDTLS_X509_BADCERT_REVOKED;
    return 0;
}

void lando_fetch_tls_free(session *s) {
    enter();
    mbedtls_ssl_free(&s->ssl);
    mbedtls_ssl_config_free(&s->config);
    mbedtls_x509_crt_free(&s->roots);
    mbedtls_x509_crl_free(&s->crls);
    leave();
    while (s->deny) {
        denied *d = s->deny;
        s->deny = d->next;
        free(d);
    }
    free(s);
}

/* A probe has no host: it accepts any certificate and sends no server name. */
static session *tls_open(const char *host) {
    static const char *protocols[] = {"http/1.1", NULL};
    session *s = calloc(1, sizeof *s);
    if (!s) return NULL;
    s->probe = !host;
    enter();
    mbedtls_ssl_init(&s->ssl);
    mbedtls_ssl_config_init(&s->config);
    mbedtls_x509_crt_init(&s->roots);
    mbedtls_x509_crl_init(&s->crls);
    int failed = psa_crypto_init() ||
        mbedtls_ssl_config_defaults(&s->config, MBEDTLS_SSL_IS_CLIENT,
            MBEDTLS_SSL_TRANSPORT_STREAM, MBEDTLS_SSL_PRESET_DEFAULT) ||
        mbedtls_ssl_conf_alpn_protocols(&s->config, protocols);
    if (!failed) {
        mbedtls_ssl_conf_min_tls_version(&s->config, MBEDTLS_SSL_VERSION_TLS1_2);
        mbedtls_ssl_conf_authmode(&s->config, host ? MBEDTLS_SSL_VERIFY_REQUIRED : MBEDTLS_SSL_VERIFY_NONE);
        mbedtls_ssl_conf_ca_chain(&s->config, &s->roots, NULL);
        mbedtls_ssl_conf_verify(&s->config, check_denied, s);
        failed = mbedtls_ssl_setup(&s->ssl, &s->config) ||
                 mbedtls_ssl_set_hostname(&s->ssl, host);
    }
    leave();
    if (failed) {
        lando_fetch_tls_free(s);
        return NULL;
    }
    mbedtls_ssl_set_bio(&s->ssl, s, send_record, receive, NULL);
    return s;
}

session *lando_fetch_tls_new(const char *host) { return host ? tls_open(host) : NULL; }

session *lando_fetch_tls_probe(void) { return tls_open(NULL); }

int lando_fetch_pem(session *s, const char *pem) {
    if (!strstr(pem, "-----BEGIN CERTIFICATE-----")) return -1;
    enter();
    int rc = mbedtls_x509_crt_parse(&s->roots, (const unsigned char *)pem, strlen(pem) + 1);
    leave();
    return rc;
}

int lando_fetch_crl(session *s, const char *pem) {
    enter();
    int rc = mbedtls_x509_crl_parse(&s->crls, (const unsigned char *)pem, strlen(pem) + 1);
    if (!rc) mbedtls_ssl_conf_ca_chain(&s->config, &s->roots, &s->crls);
    leave();
    return rc;
}

int lando_fetch_der(session *s, const unsigned char *bytes, size_t len, int mode) {
    if (mode == 2) {
        if (len > SIZE_MAX - sizeof(denied)) return -1;
        denied *d = malloc(sizeof *d + len);
        if (!d) return -1;
        d->next = s->deny;
        d->len = len;
        memcpy(d->der, bytes, len);
        s->deny = d;
        return 0;
    }
    enter();
    int rc = 0;
    if (mode == 1) {
        mbedtls_x509_crt crt;
        mbedtls_x509_crt_init(&crt);
        rc = mbedtls_x509_crt_parse_der(&crt, bytes, len) || !mbedtls_x509_crt_get_ca_istrue(&crt);
        mbedtls_x509_crt_free(&crt);
    }
    if (!rc) rc = mbedtls_x509_crt_parse_der(&s->roots, bytes, len);
    leave();
    return rc;
}

int lando_fetch_supply(session *s, const unsigned char *src, size_t n) {
    if (s->available || !n || n > sizeof s->in) return -1;
    memcpy(s->in, src, n);
    s->offset = 0;
    s->available = n;
    return 0;
}

int lando_fetch_drain(session *s, unsigned char *dst, size_t n) {
    if (n < s->pending) return -1;
    int count = (int)s->pending;
    memcpy(dst, s->out, s->pending);
    s->pending = 0;
    return count;
}

static int result(session *s, int rc) {
    if (rc >= 0) return rc;
    /* TLS 1.3 returns WANT_READ to process NewSessionTicket even when the
     * same socket read supplied the next ticket or application record. */
    if (rc == MBEDTLS_ERR_SSL_WANT_READ) return s->available ? -2 : -1;
    if (rc == MBEDTLS_ERR_SSL_WANT_WRITE || rc == MBEDTLS_ERR_SSL_RECEIVED_NEW_SESSION_TICKET) return -2;
    if (rc == MBEDTLS_ERR_X509_CERT_VERIFY_FAILED) {
        uint32_t flags = mbedtls_ssl_get_verify_result(&s->ssl);
        return flags == MBEDTLS_X509_BADCERT_NOT_TRUSTED ? -3 : -4;
    }
    return -5;
}

int lando_fetch_handshake(session *s) {
    enter();
    int rc = result(s, mbedtls_ssl_handshake(&s->ssl));
    if (!rc && !s->probe && mbedtls_ssl_get_verify_result(&s->ssl)) rc = -4;
    leave();
    return rc;
}

int lando_fetch_read(session *s, unsigned char *dst, size_t n) {
    enter();
    int rc = mbedtls_ssl_read(&s->ssl, dst, n);
    rc = rc == MBEDTLS_ERR_SSL_PEER_CLOSE_NOTIFY ? 0 : result(s, rc);
    leave();
    return rc;
}

int lando_fetch_write(session *s, const unsigned char *src, size_t n) {
    enter();
    int rc = result(s, mbedtls_ssl_write(&s->ssl, src, n));
    leave();
    return rc;
}

psa_hash_operation_t *lando_fetch_hash_new(void) {
    psa_hash_operation_t *op = malloc(sizeof *op);
    if (!op) return NULL;
    enter();
    *op = psa_hash_operation_init();
    int failed = psa_crypto_init() || psa_hash_setup(op, PSA_ALG_SHA_256);
    leave();
    if (!failed) return op;
    free(op);
    return NULL;
}

int lando_fetch_hash_update(psa_hash_operation_t *op, const unsigned char *bytes, size_t len) {
    enter();
    int rc = psa_hash_update(op, bytes, len);
    leave();
    return rc;
}

int lando_fetch_hash_finish(psa_hash_operation_t *op, unsigned char *dst, size_t len) {
    size_t written;
    enter();
    int failed = psa_hash_finish(op, dst, len, &written) || written != 32;
    leave();
    return failed;
}

void lando_fetch_hash_free(psa_hash_operation_t *op) {
    enter();
    psa_hash_abort(op);
    leave();
    free(op);
}

int lando_fetch_checksum(uint32_t bits, const unsigned char *bytes, size_t len,
                         unsigned char *dst, size_t cap) {
    psa_algorithm_t alg;
    switch (bits) {
        case 160: alg = PSA_ALG_SHA_1; break; /* legacy npm dist.shasum */
        case 224: alg = PSA_ALG_SHA_224; break;
        case 256: alg = PSA_ALG_SHA_256; break;
        case 384: alg = PSA_ALG_SHA_384; break;
        case 512: alg = PSA_ALG_SHA_512; break;
        default: return -1;
    }
    size_t written;
    enter();
    int failed = psa_crypto_init() || psa_hash_compute(alg, bytes, len, dst, cap, &written) || written != cap;
    leave();
    return failed;
}
