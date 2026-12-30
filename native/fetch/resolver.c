#ifndef _WIN32
#define _POSIX_C_SOURCE 200809L
#include <arpa/inet.h>
#include <netdb.h>
#include <pthread.h>
#else
#include <winsock2.h>
#include <ws2tcpip.h>
#include <windows.h>
#endif
#include <stdatomic.h>
#include <stdlib.h>
#include <string.h>

/* The system resolver can outlive a cancelled request. It owns a second
 * reference and no caller memory, sockets or poll handles. Bound the number
 * of unresolved calls even when every caller has gone away. */
static atomic_uint outstanding;
typedef struct {
    atomic_int refs, status;
    char host[256];
    char addresses[8192];
} lookup;

void lando_fetch_dns_release(lookup *job) {
    if (atomic_fetch_sub(&job->refs, 1) == 1) free(job);
}

static int resolve_host(lookup *job) {
    struct addrinfo hints = {0}, *list = NULL;
    hints.ai_socktype = SOCK_STREAM;
    int rc = getaddrinfo(job->host, NULL, &hints, &list);
    if (rc) return rc == EAI_NONAME ? -1 : -2;
    size_t n = 0;
    for (struct addrinfo *p = list; p; p = p->ai_next) {
        const void *addr;
        if (p->ai_family == AF_INET) addr = &((struct sockaddr_in *)p->ai_addr)->sin_addr;
        else if (p->ai_family == AF_INET6) addr = &((struct sockaddr_in6 *)p->ai_addr)->sin6_addr;
        else continue;
        char ip[INET6_ADDRSTRLEN];
        if (!inet_ntop(p->ai_family, addr, ip, sizeof ip) ||
            n + 1 + strlen(ip) > sizeof job->addresses) {
            freeaddrinfo(list);
            return -2;
        }
        if (n) job->addresses[n++] = '\n';
        memcpy(job->addresses + n, ip, strlen(ip));
        n += strlen(ip);
    }
    freeaddrinfo(list);
    return n ? (int)n : -1;
}

#ifdef _WIN32
static DWORD WINAPI worker(void *arg) {
    WSADATA data;
    int rc = -2;
    if (!WSAStartup(MAKEWORD(2, 2), &data)) {
        rc = resolve_host(arg);
        WSACleanup();
    }
#else
static void *worker(void *arg) {
    int rc = resolve_host(arg);
#endif
    lookup *job = arg;
    atomic_fetch_sub(&outstanding, 1);
    atomic_store(&job->status, rc);
    lando_fetch_dns_release(job);
    return 0;
}

lookup *lando_fetch_dns_start(const char *host) {
    lookup *job = calloc(1, sizeof *job);
    if (!job) return NULL;
    atomic_init(&job->refs, 2);
    atomic_init(&job->status, 0);
    if (strlen(host) >= sizeof job->host) { free(job); return NULL; }
    strcpy(job->host, host);
    if (atomic_fetch_add(&outstanding, 1) < 32) {
#ifdef _WIN32
        HANDLE thread = CreateThread(NULL, 0, worker, job, 0, NULL);
        if (thread) {
            CloseHandle(thread);
            return job;
        }
#else
        pthread_t thread;
        pthread_attr_t attr;
        if (!pthread_attr_init(&attr)) {
            int failed = pthread_attr_setdetachstate(&attr, PTHREAD_CREATE_DETACHED) ||
                         pthread_create(&thread, &attr, worker, job);
            pthread_attr_destroy(&attr);
            if (!failed) return job;
        }
#endif
    }
    atomic_fetch_sub(&outstanding, 1);
    free(job);
    return NULL;
}

int lando_fetch_dns_result(lookup *job, char *out, size_t cap) {
    int rc = atomic_load(&job->status);
    if (rc > 0) {
        if ((size_t)rc > cap) return -2;
        memcpy(out, job->addresses, (size_t)rc);
    }
    return rc;
}
