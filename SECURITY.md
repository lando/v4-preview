# Security policy

## Scope

Lando 4 is a local development tool. It is built for developers working with project repositories, Landofiles, and plugins or templates they choose to install and trust. It protects a developer's private Lando state, sockets, and secrets from other unprivileged local users on the same host (except where a documented platform limit applies, such as the Windows guest-bridge loopback broker for forwarded SSH and GPG agents). Running production workloads, hosting multi-tenant untrusted code, and sandboxing trusted plugins or approved host code from the user running Lando are outside its threat model.

## What to report

Please report issues like these:

- Unintended network exposure: the router, a published port, or `lando share` making more reachable than you explicitly shared.
- Unauthorized access to host files, private sockets, or SSH and GPG keys, or leaking resolved `${secret:...}` values (for example in logs, plan caches, transcripts, or errors).
- Command injection, privilege escalation, or bypassing trust and approval checks for projects, templates, or plugins.
- Tampering with Lando releases, binaries, checksums, or signatures.

## Expected behavior

These are expected and are not vulnerabilities:

- The documented default credentials for local development services, including databases, MinIO, RabbitMQ, and Meilisearch.
- Commands and code you authored in a project you trust, such as `build` steps, `tooling`, lifecycle `events`, service commands, and approved host scripts or TypeScript Landofiles. Lando runs them as written.
- A service or the router listening on an interface or port you chose to bind, such as a service port's `host_ip`, an endpoint's `publication.bindAddress`, or global `router.bindAddress`.
- Services in a started app requesting signatures through the forwarded SSH agent sidecar, your host SSH agent when `sshAgent.sidecar` is `false`, or your host GPG agent when `gpgAgent.forward` is `true`.
- `lando setup` creating a local certificate authority and trusting it on your machine so browsers accept local HTTPS (such as `*.lndo.site` and configured app domains). Pass `--skip-install-ca` if you do not want Lando to modify host trust stores.
- Unsigned `v4.0.0-dev.N` alpha prerelease binaries, which currently publish `SHA256SUMS` only (see [Alpha install and bug reports](./docs/alpha-install-and-bug-reports.md#installers-and-update-manifests-not-yet-available)).

## Third-party apps, plugins, and dependencies

A vulnerability in your own application, or in a third-party plugin, belongs with that project's maintainers, unless the way Lando integrates it causes the impact.

For a dependency advisory, include the advisory ID, the affected component and version, and a concrete explanation of how it affects someone using Lando 4.

## Reporting a vulnerability

Report privately through [GitHub Private Vulnerability Reporting](https://github.com/lando/v4-preview/security/advisories/new) on this repository. Please do not post exploit details in public issues.

Include:

- The output of `lando --version`
- Your operating system and container provider
- A minimal `.lando.yml` or steps to reproduce
- The impact
