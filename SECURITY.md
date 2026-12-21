# Security policy

## Scope

Lando 4 is a local development tool. It is built for developers who work with project repositories, `.lando.yml` files, and plugins or templates they choose to install and trust. Running production workloads and isolating untrusted users from each other on a shared host are outside its threat model.

## What to report

Please report issues like these:

- Unintended network exposure: the proxy, a published port, or `lando share` making more reachable than you explicitly shared.
- Unauthorized access to host files, SSH keys, or the values behind `${secret:...}` references.
- Command injection or privilege escalation caused by an untrusted template, plugin, or other input.
- Tampering with Lando releases, binaries, or checksums and signatures.

## Expected behavior

These are expected and are not vulnerabilities:

- The documented default credentials for local development databases.
- Commands you wrote under `tooling` or `build` in a `.lando.yml` you trust. Lando runs them as written.
- A service or the proxy listening on an interface or port you chose to bind, for example with `bindAddress` or `router.bindAddress`.
- `lando setup` creating a local certificate authority and trusting it on your machine so browsers accept `*.lndo.site` HTTPS.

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
