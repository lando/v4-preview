#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "mbedtls/asn1write.h"
#include "mbedtls/oid.h"
#include "mbedtls/pem.h"
#include "mbedtls/platform.h"
#include "mbedtls/platform_util.h"
#include "mbedtls/x509_crt.h"
#include "psa/crypto.h"
#ifdef _WIN32
#include <winsock2.h>
#include <ws2tcpip.h>
#else
#include <arpa/inet.h>
#endif
#include "crypto_lock.h"

static int parse(mbedtls_x509_crt *crt, const char *text) {
    return strncmp(text, "-----BEGIN CERTIFICATE-----", 27) ||
        mbedtls_x509_crt_parse(crt, (const unsigned char *)text, strlen(text) + 1);
}

static int paired(mbedtls_x509_crt *crt, mbedtls_pk_context *key, const char *pem) {
    return !mbedtls_pk_parse_key(key, (const unsigned char *)pem, strlen(pem) + 1, NULL, 0)
        && !mbedtls_pk_check_pair(&crt->pk, key);
}

int lando_fetch_matches(const char *pem, const char *private_key) {
    enter();
    mbedtls_x509_crt crt;
    mbedtls_pk_context key;
    mbedtls_x509_crt_init(&crt);
    mbedtls_pk_init(&key);
    int ok = !psa_crypto_init() && !parse(&crt, pem) && paired(&crt, &key, private_key);
    mbedtls_pk_free(&key);
    mbedtls_x509_crt_free(&crt);
    leave();
    return ok;
}

/* Only this offline verifier uses caller time. TLS always uses the system
 * clock. Re-evaluate both date flags on every chain member, no other flags. */
static int at_time(void *ctx, mbedtls_x509_crt *crt, int depth, uint32_t *flags) {
    (void)depth;
    *flags &= ~(MBEDTLS_X509_BADCERT_EXPIRED | MBEDTLS_X509_BADCERT_FUTURE);
    if (mbedtls_x509_time_cmp(&crt->valid_from, ctx) > 0) *flags |= MBEDTLS_X509_BADCERT_FUTURE;
    if (mbedtls_x509_time_cmp(&crt->valid_to, ctx) <= 0) *flags |= MBEDTLS_X509_BADCERT_EXPIRED;
    return 0;
}

int lando_fetch_verify(const char *pem, const char *root, int64_t ms) {
    enter();
    mbedtls_x509_crt chain, ca;
    mbedtls_x509_crt_init(&chain);
    mbedtls_x509_crt_init(&ca);
    mbedtls_x509_time now;
    uint32_t flags;
    int ok = ms >= 0 && !mbedtls_x509_time_gmtime(ms / 1000, &now) &&
        !psa_crypto_init() && !parse(&chain, pem) && !parse(&ca, root) &&
        !ca.next && mbedtls_x509_crt_get_ca_istrue(&ca) &&
        !mbedtls_x509_crt_verify(&chain, &ca, NULL, NULL, &flags, at_time, &now) && !flags;
    mbedtls_x509_crt_free(&ca);
    mbedtls_x509_crt_free(&chain);
    leave();
    return ok;
}

typedef struct {
    char *out;
    size_t len, cap;
} fields;

static int append(fields *f, const void *p, size_t n) {
    if (n >= f->cap - f->len || (n && memchr(p, 0, n))) return -1;
    if (n) memcpy(f->out + f->len, p, n);
    f->len += n;
    f->out[f->len++] = 0;
    return 0;
}

static int date(fields *f, mbedtls_x509_time t) {
    char buf[21];
    int n = snprintf(buf, sizeof buf, "%04d-%02d-%02dT%02d:%02d:%02dZ",
                     t.year, t.mon, t.day, t.hour, t.min, t.sec);
    return n == 20 ? append(f, buf, 20) : -1;
}

static int inspect(mbedtls_x509_crt *crt, fields *f) {
    char buf[8192];
    int n = mbedtls_x509_dn_gets(buf, sizeof buf, &crt->subject);
    if (n < 0 || append(f, buf, n)) return -1;
    n = mbedtls_x509_dn_gets(buf, sizeof buf, &crt->issuer);
    if (n < 0 || append(f, buf, n)) return -1;
    const mbedtls_x509_name *cn = &crt->subject;
    while (cn && MBEDTLS_OID_CMP(MBEDTLS_OID_AT_CN, &cn->oid)) cn = cn->next;
    if (append(f, cn ? cn->val.p : NULL, cn ? cn->val.len : 0) ||
        date(f, crt->valid_from) || date(f, crt->valid_to)) return -1;
    for (const mbedtls_x509_sequence *s = &crt->subject_alt_names; s; s = s->next) {
        const mbedtls_x509_buf *v = &s->buf;
        if (v->tag == (MBEDTLS_ASN1_CONTEXT_SPECIFIC | MBEDTLS_X509_SAN_DNS_NAME)) {
            if (append(f, "dns", 3) || append(f, v->p, v->len)) return -1;
        } else if (v->tag == (MBEDTLS_ASN1_CONTEXT_SPECIFIC | MBEDTLS_X509_SAN_IP_ADDRESS)) {
            if ((v->len != 4 && v->len != 16) ||
                !inet_ntop(v->len == 4 ? AF_INET : AF_INET6, v->p, buf, sizeof buf) ||
                append(f, "ip", 2) || append(f, buf, strlen(buf))) return -1;
        }
    }
    return (int)f->len;
}

int lando_fetch_inspect(const char *pem, char *out, size_t cap, uint32_t *ca, uint32_t *usage) {
    enter();
    mbedtls_x509_crt crt;
    mbedtls_x509_crt_init(&crt);
    fields f = { out, 0, cap };
    int rc = -1;
    if (!psa_crypto_init() && !parse(&crt, pem)) {
        *ca = mbedtls_x509_crt_get_ca_istrue(&crt);
        /* The public usage predicate also accepts missing key usage and
         * applies special agreement rules. Inspection needs the raw bits. */
        *usage = crt.MBEDTLS_PRIVATE(key_usage);
        rc = inspect(&crt, &f);
    }
    mbedtls_x509_crt_free(&crt);
    leave();
    return rc;
}

/* mkcert reads PrivateKeyInfo, not the PKCS#1 PEM that pk_write_key_pem emits. */
static int write_pkcs8(const mbedtls_pk_context *key, unsigned char *out, size_t cap) {
    static const char rsa_encryption[] = MBEDTLS_OID_PKCS1 "\x01";
    unsigned char der[4096];
    unsigned char *end = der + sizeof der;
    int len = mbedtls_pk_write_key_der(key, der, sizeof der);
    int rc = -1;
    size_t pem_len = 0;
    if (len > 0) {
        unsigned char *p = end - len;
        if (mbedtls_asn1_write_len(&p, der, (size_t)len) >= 0 &&
            mbedtls_asn1_write_tag(&p, der, MBEDTLS_ASN1_OCTET_STRING) >= 0 &&
            mbedtls_asn1_write_algorithm_identifier(&p, der, rsa_encryption, sizeof rsa_encryption - 1, 0) >= 0 &&
            mbedtls_asn1_write_int(&p, der, 0) >= 0 &&
            mbedtls_asn1_write_len(&p, der, (size_t)(end - p)) >= 0 &&
            mbedtls_asn1_write_tag(&p, der, MBEDTLS_ASN1_CONSTRUCTED | MBEDTLS_ASN1_SEQUENCE) >= 0)
            rc = mbedtls_pem_write_buffer("-----BEGIN PRIVATE KEY-----\n", "-----END PRIVATE KEY-----\n",
                                          p, (size_t)(end - p), out, cap, &pem_len);
    }
    mbedtls_platform_zeroize(der, sizeof der);
    return rc;
}

int lando_fetch_generate_rsa(uint32_t bits, unsigned char *out, size_t cap) {
    if (bits != 2048 && bits != 3072 && bits != 4096) return -1;
    enter();
    psa_key_attributes_t attributes = PSA_KEY_ATTRIBUTES_INIT;
    psa_set_key_type(&attributes, PSA_KEY_TYPE_RSA_KEY_PAIR);
    psa_set_key_bits(&attributes, bits);
    psa_set_key_usage_flags(&attributes, PSA_KEY_USAGE_EXPORT | PSA_KEY_USAGE_SIGN_HASH);
    psa_set_key_algorithm(&attributes, PSA_ALG_RSA_PKCS1V15_SIGN(PSA_ALG_SHA_256));
    mbedtls_svc_key_id_t id = MBEDTLS_SVC_KEY_ID_INIT;
    mbedtls_pk_context key;
    mbedtls_pk_init(&key);
    int failed = psa_crypto_init() || psa_generate_key(&attributes, &id) ||
        mbedtls_pk_copy_from_psa(id, &key) || write_pkcs8(&key, out, cap);
    mbedtls_pk_free(&key);
    psa_destroy_key(id);
    psa_reset_key_attributes(&attributes);
    leave();
    return failed ? -1 : (int)strlen((char *)out);
}

static int leaf_extensions(mbedtls_x509write_cert *crt, const unsigned char *names, size_t len) {
    mbedtls_asn1_sequence eku = { .buf = {
        MBEDTLS_ASN1_OID, MBEDTLS_OID_SIZE(MBEDTLS_OID_SERVER_AUTH), (unsigned char *)MBEDTLS_OID_SERVER_AUTH
    }};
    if (!len || mbedtls_x509write_crt_set_ext_key_usage(crt, &eku)) return -1;
    /* Each validated name is a tag, one length byte and DNS or binary IP bytes. */
    mbedtls_x509_san_list *head = NULL;
    int rc = -1;
    while (len) {
        if (len < 3 || names[1] == 0 || len < 2u + names[1]) goto end;
        mbedtls_x509_san_list *node = calloc(1, sizeof *node);
        if (!node) goto end;
        node->next = head;
        head = node;
        node->node.type = names[0];
        node->node.san.unstructured_name.p = (unsigned char *)names + 2;
        node->node.san.unstructured_name.len = names[1];
        len -= 2u + names[1];
        names += 2u + names[1];
    }
    rc = mbedtls_x509write_crt_set_subject_alternative_name(crt, head);
end:
    while (head) {
        mbedtls_x509_san_list *next = head->next;
        free(head);
        head = next;
    }
    return rc;
}

static int stamp(char out[15], int64_t ms) {
    mbedtls_x509_time t;
    if (ms < 0 || mbedtls_x509_time_gmtime(ms / 1000, &t)) return -1;
    return snprintf(out, 15, "%04d%02d%02d%02d%02d%02d", t.year, t.mon, t.day,
                    t.hour, t.min, t.sec) != 14;
}

/* The issuer must repeat the root's subject byte for byte: Go, and so Traefik,
 * finds a leaf's root by comparing the encoded names, and mkcert writes some
 * attributes as PrintableString where a name parsed from text becomes UTF-8. */
static int copy_name(mbedtls_asn1_named_data **out, const mbedtls_x509_name *name) {
    for (; name; name = name->next) {
        mbedtls_asn1_named_data *copy = mbedtls_calloc(1, sizeof *copy);
        if (!copy) return -1;
        copy->next = *out;
        *out = copy;
        /* The writer puts every attribute in a set of its own. */
        if (name->MBEDTLS_PRIVATE(next_merged) ||
            !(copy->oid.p = mbedtls_calloc(1, name->oid.len + 1)) ||
            !(copy->val.p = mbedtls_calloc(1, name->val.len + 1))) return -1;
        memcpy(copy->oid.p, name->oid.p, copy->oid.len = name->oid.len);
        memcpy(copy->val.p, name->val.p, copy->val.len = name->val.len);
        copy->val.tag = name->val.tag;
    }
    return 0;
}

int lando_fetch_sign(const char *root, const char *root_key, const char *subject, const char *pem,
                     int64_t start, int64_t end, const unsigned char *names, size_t len,
                     unsigned char *out, size_t cap) {
    int is_root = !*root && !*root_key && !len;
    if (start / 1000 >= end / 1000 || (!is_root && (!*root || !*root_key))) return -1;
    enter();
    mbedtls_x509_crt ca;
    mbedtls_pk_context key, signer;
    mbedtls_x509write_cert crt;
    mbedtls_x509_crt_init(&ca);
    mbedtls_pk_init(&key);
    mbedtls_pk_init(&signer);
    mbedtls_x509write_crt_init(&crt);
    char from[15], to[15];
    unsigned char serial[16];
    int rc = -1;
    if (psa_crypto_init() || psa_generate_random(serial, sizeof serial) ||
        stamp(from, start) || stamp(to, end) ||
        mbedtls_pk_parse_key(&key, (const unsigned char *)pem, strlen(pem) + 1, NULL, 0)) goto done;
    if (!is_root && (parse(&ca, root) || ca.next || !mbedtls_x509_crt_get_ca_istrue(&ca) ||
        mbedtls_x509_crt_check_key_usage(&ca, MBEDTLS_X509_KU_KEY_CERT_SIGN) ||
        !paired(&ca, &signer, root_key))) goto done;
    serial[0] = (serial[0] & 0x7f) | 1;
    mbedtls_x509write_crt_set_version(&crt, MBEDTLS_X509_CRT_VERSION_3);
    mbedtls_x509write_crt_set_md_alg(&crt, MBEDTLS_MD_SHA256);
    mbedtls_x509write_crt_set_subject_key(&crt, &key);
    mbedtls_x509write_crt_set_issuer_key(&crt, is_root ? &key : &signer);
    if (mbedtls_x509write_crt_set_serial_raw(&crt, serial, sizeof serial) ||
        mbedtls_x509write_crt_set_subject_name(&crt, subject) ||
        (is_root ? mbedtls_x509write_crt_set_issuer_name(&crt, subject) :
            copy_name(&crt.MBEDTLS_PRIVATE(issuer), &ca.subject)) ||
        mbedtls_x509write_crt_set_validity(&crt, from, to) ||
        mbedtls_x509write_crt_set_basic_constraints(&crt, is_root, is_root ? 0 : -1) ||
        mbedtls_x509write_crt_set_key_usage(&crt, is_root ? MBEDTLS_X509_KU_KEY_CERT_SIGN :
            MBEDTLS_X509_KU_DIGITAL_SIGNATURE | MBEDTLS_X509_KU_KEY_ENCIPHERMENT) ||
        (is_root ? mbedtls_x509write_crt_set_subject_key_identifier(&crt) : leaf_extensions(&crt, names, len)) ||
        mbedtls_x509write_crt_pem(&crt, out, cap)) goto done;
    rc = (int)strlen((char *)out);
done:
    mbedtls_x509write_crt_free(&crt);
    mbedtls_pk_free(&signer);
    mbedtls_pk_free(&key);
    mbedtls_x509_crt_free(&ca);
    leave();
    return rc;
}
