---
title: Lando
description: Lando runs your project's whole local development stack from one config file, on a container runtime you control.
template: splash
head:
  - tag: title
    content: Lando local development environments from one config file
hero:
  image:
    file: ./src/assets/lando-logo.svg
    alt: Lando logo
  tagline: Define your local development stack in one file. Lando builds and runs its services in containers.
  actions:
    - text: Install Lando
      link: ./guides/install/posix-installer/
      icon: right-arrow
      variant: primary
    - text: Start with the tutorial
      link: ./guides/tutorial/app-lifecycle/
      icon: open-book
      variant: minimal
---

## What Lando is

Lando runs your app services and everyday tooling from a `.lando.yml` config file, called a Landofile. Keep the appserver, database, cache, and their configuration together so your team can share the same stack definition.

Those services run in containers on a runtime you control: Lando-managed Podman by default, or a system Docker or Podman install you already have. You configure your app. Lando deals with the containers.

## Where to go next

| Section | What's there |
| --- | --- |
| [Install](./guides/install/posix-installer/) | Installers for Linux, macOS, WSL, and [Windows](./guides/install/windows-installer/), plus [GitHub release](./guides/install/github-releases/) downloads and checksum verification. |
| [Alpha install and bug reports](./alpha-install-and-bug-reports/) | Release status, current install limits, and what to attach to a bug report. |
| [Tutorial](./guides/tutorial/app-lifecycle/) | Start here: learn the everyday commands for starting, inspecting, and tearing down apps. |
| [Recipes](./recipes/wordpress/) | Start with WordPress, or choose another ready-made app stack. |
| [Reference](./reference/commands/) | Generated command and schema reference, down to individual flags. |
| [Embedding](./embedding/) | Drive the `@lando/core` library API from your own application. |

## Report a problem

If you hit a problem, follow [Alpha install and bug reports](./alpha-install-and-bug-reports/) to collect the diagnostics maintainers need. To report a security vulnerability, follow [SECURITY.md](../SECURITY.md) instead of opening a public issue.
