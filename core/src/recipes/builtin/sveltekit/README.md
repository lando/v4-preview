# sveltekit

Use this recipe for a SvelteKit frontend with an optional database. The adapter
picker records your choice in `SVELTEKIT_ADAPTER`; it does not install or
configure the adapter package.

## Host prerequisites

- Lando v4 install with `provider-lando` or `provider-docker`.

## Generated services

- `web`: `node:lts`, `node:22`, `node:24`, or `node:26` (prompt: `node`), exposes Vite's default
  port 5173 with `SVELTEKIT_ADAPTER` env hint.
- `database`: `postgres` or `mariadb` when prompt `database` is not `none`.

## Generated tooling

- `lando svelte …`: the project's installed `svelte-kit` CLI, run through
  the project's package manager. It never downloads SvelteKit, so install
  dependencies first.
- `lando npm …`: npm inside the web service.

## Limitations

- Adapter picker is informational: it sets a `SVELTEKIT_ADAPTER` env hint but
  does not install or configure `@sveltejs/adapter-*`. Users wire the adapter
  through the generated tooling.
- There is no dedicated SvelteKit service type; the recipe uses the bundled
  Node service type selected by the `node` option.
