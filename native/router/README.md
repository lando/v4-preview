# Native router

Traefik dynamic configuration, the shared mkcert CA, leaf certificates, and
the host-proxy socket. Lifecycle operations live in `ops`; this package is the
mutation and proof surface those operations call.

## Ops signatures

An `ops` owner starts against these functions. Names may change; the
separation may not. `RouteOwner` is derived from recorded plan identity and is
never a caller string used as a path component.

```
check_routes(scope, plan) -> Unrouted | RouteIntent
  Router selection, before hooks or mutation.

prepare_ingress(lease: GlobalLease, config) -> PreparedIngress
  Acquired advertised HTTP and HTTPS authorities. Not live proof.

replace_routes(intent, ingress, cancel) -> ServedRoutes
  Holds one cross-process lock on the canonical router tree from snapshot
  through writes, Windows restart, live proof and acknowledgement.
  Returns the owner, a checked generation, accepted routes, and observed
  authorities. A warm apply proves the live graph and TLS with no writes,
  no issuance, no restart and no fixed sleep. Issuer-only drift writes only
  the issuer. Key before certificate; owner YAML last with its digest marker;
  metadata first line unchanged.

withdraw_routes(scope, owner, cancel) -> Withdrawn | Skipped(reason)
  Needs no setup or CA. `Skipped` is not cleanup proof. Persist the
  withdrawal obligation before the unlink so a new process can finish a
  failed Windows reload. A non-absence delete error propagates.

prepare_service_tls(plan) -> PreparedActivation
  Private constructor binds owner, certificate request, bind sources and
  digest.
```

Lock order for global work is policy, then the global runtime root, then this
router mutation lock. A router reload never re-enters global orchestration.

## Host proxy

`execute(call: AuthorizedCall, output, cancel)` is the only run path. Only the
restricted dispatcher constructs `AuthorizedCall` after resolving the
canonical built-in command, pinning app, provider and roots, checking
realpath and app discovery, and projecting supported forwarded context.
Caller and depth headers are untrusted. Authenticate before reading the body.

## Certificates

`CertificateCrypto` is the RSA, X.509, verify and leaf-sign seam. The durable
implementation is the static TLS library from `blood-ws/net`. `OpenSslCli` is
the development layer until that library is wired. No host `openssl` in the
end state.
