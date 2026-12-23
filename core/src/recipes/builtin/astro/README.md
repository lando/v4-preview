# astro

Use this recipe for an Astro frontend with an optional content-source database.
It uses a Node-based development or preview server; deployment adapters are not
installed or configured for you.

## Host prerequisites

- Lando v4 install with `provider-lando` or `provider-docker`.

## Generated services

- `web`: `node:lts`, `node:22`, `node:24`, or `node:26` (prompt: `node`), exposes Astro's default
  port 4321.
- `database`: `postgres` or `mariadb` when prompt `database` is not `none`.

## Generated tooling

- `lando astro …`: the project's installed Astro CLI, run through the
  project's package manager. It never downloads Astro, so install
  dependencies first.
- `lando npm …`: npm inside the web service.

## Limitations

- There is no dedicated Astro service type; the recipe uses the bundled
  Node service type selected by the `node` option, with no build presets.
- The recipe does not install or configure Astro adapters (Vercel, Netlify,
  Cloudflare). It assumes a Node-based dev/preview server; add an adapter
  through `lando npm` if your deployment needs one.
