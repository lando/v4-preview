# nextjs

Use this recipe for a Next.js frontend with an optional database. It configures
the stack but does not download or start Next.js. The Auth helper picker records
your choice as an environment hint; you still install and configure that helper.

## Host prerequisites

- Lando v4 install with `provider-lando` or `provider-docker`.

## Init contract

- `lando init --recipe nextjs` writes `.lando.yml` only and downloads no
  application code. The app comes from `lando nextjs-scaffold` after
  `lando start`, or from an existing project (`lando npm install`, then
  `lando next dev`).
- `lando start` does not launch Next. `lando next dev` runs in the foreground
  on port 3000.

## Generated services

- `web`: `node:lts`, `node:22`, `node:24`, or `node:26` (prompt: `node`), exposes Next.js's default
  port 3000. `NEXTAUTH_PROVIDER` env hint captures the picked Auth helper.
- `database`: `postgres` or `mariadb` (omitted when prompt `database` is
  `none`).

## Generated tooling

- `lando next ...`: the project's installed Next.js CLI, run through the
  project's package manager. It never downloads Next.js.
- `lando npm ...`: npm inside the web service.
- `lando nextjs-scaffold`: `create-next-app@16.4.0` inside the web service
  (empty TypeScript App Router template: ESLint, no Tailwind, no `src/`,
  `@/*` alias, Turbopack). Generates in a temp directory, copies into the app
  root without overwriting `.lando.yml` or existing files, then runs
  `npm install` in `/app`; dependencies land in the `node_modules` volume
  mounted at `/app/node_modules`. Refuses any existing `package.json`. A
  top-level collision aborts before copying and names the first conflicting
  path. If `npm install` fails, generated sources stay; fix the npm error and
  run `lando npm install`.

## Limitations

- Auth picker (`nextauth`, `clerk`, `none`) sets only the
  `NEXTAUTH_PROVIDER` environment hint. Install and configure the chosen helper
  through the generated tooling.
- There is no dedicated Next.js service type; the recipe uses the bundled
  Node service type selected by the `node` option, with no build presets.
