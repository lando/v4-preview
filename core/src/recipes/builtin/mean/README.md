# mean

Use this recipe to start an Express API with MongoDB and optional Redis.
Express and MongoDB are fixed choices: there is no framework or database
picker. The bundled MEAN starter includes a hello-world server you can open after
starting the stack.

The `api` command is `[":node-install-run", "start"]`. Each time the `api` process starts, it installs the project's dependencies with the project's package manager (npm for the scaffold), then runs the `start` script, `node server.js`, which serves the Express scaffold on port `3000`. A failed install means the server does not start. Run `lando start`, then `lando info` and open the `api` URL in a browser to see the welcome page. A default `curl` request gets `Hello from Lando` in plain text. Use `lando npm` and `lando node` for tooling inside `api`.

## Generated services

- `api`: `node:lts`, `node:22`, `node:24`, or `node:26` (prompt: `node`).
- `database`: `mongodb`.
- `cache`: `redis` (only when prompt `redis` answers `true`).

## Bundled starter files

- `.lando.yml`
- `package.json` with Express and a `start` script
- `server.js` Express hello-world

The scaffold closes its HTTP server on SIGTERM or SIGINT and exits within five seconds if connections linger.
