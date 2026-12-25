# Start a Node app with environment expressions

Create a `.lando.yml` with one Node service whose Node version and `LOG_LEVEL`
are resolved from your environment when Lando loads the app. The recipe has no
options beyond the app name.

Before you begin, install Lando and complete provider setup. For a new app,
run the initialization command from the directory that will contain it. If this
README is already in a generated app, skip the `lando init` and `cd` lines below. Run
the remaining app commands from that directory.

```sh
lando init --recipe node-ts --name=my-node-ts --yes
cd my-node-ts
lando start
lando info
```

The generated Landofile reads two environment variables at load time:

| Variable | Used for | Fallback |
| --- | --- | --- |
| `LANDO_NODE_VERSION` | the `web` service type, `node:<value>`: `lts`, `22`, `24`, or `26` | `lts`, Lando's current Node LTS major |
| `LOG_LEVEL` | `LOG_LEVEL` inside the `web` service | `info` |

Set either one in your shell before `lando start` and the app picks it up on the next load. You do not need to regenerate the Landofile or add another config file. A version Lando doesn't ship fails before any container starts and lists the supported values.

```sh
LANDO_NODE_VERSION=22 lando start
```

The `web` service also carries the primary route, so `lando start` prints the app URL at `https://<app-name>.lndo.site`. `lando info` repeats it. HTTP requests redirect to HTTPS; set `scheme: both` on the route to serve plain HTTP too. The Node service stays idle until you add a server command. It supplies `PORT` from `port:` (default `3000`); read `process.env.PORT` in your server and bind all interfaces. An unequal or malformed authored `environment.PORT` fails planning, so change `port:` instead.

Open the generated Landofile once the scaffold lands. It is short on purpose: one service, one route, two environment lookups. Copy the pattern when your own app needs config that changes between machines.

To see what Lando resolved from it without starting anything, print the loaded config:

```sh
lando app:config --format=json
```

## Use Yarn or pnpm

The recipe writes no `package.json`, so you get npm from the Node image by default, through `lando npm` and `lando npx`. When you add a project that uses Yarn or pnpm, keep that choice in the project. Declare the exact release once in `package.json`, for example
`"packageManager": "pnpm@9.15.0"`. The `web` service installs that release
when Lando builds its image on `lando start`, and swaps `lando npm` and
`lando npx` for `lando pnpm` and `lando pnpx`. A Yarn project gets
`lando yarn`. You don't declare any of it in the Landofile, and you don't run
Corepack.

```sh
lando start
lando pnpm --version
lando pnpm install
```

`lando pnpm --version` prints the pinned version and needs no network. The
install downloads your dependencies, so it does. See
[Use your project's package manager](https://lando.github.io/v4-preview/guides/services/node/#use-your-projects-package-manager).

To remove containers and networks but keep named data volumes, run `lando destroy --keep-data`. Without `--keep-data`, Lando deletes those volumes, including any databases stored there. See [Keep data across stop, restart, and destroy](https://lando.github.io/v4-preview/guides/tutorial/app-lifecycle/#keep-data-across-stop-restart-and-destroy).

## 1. scaffold

```bash
lando init --recipe node-ts --name=my-node-ts --yes
```

## 2. inspect

```bash
lando app:config --format=json
```

## Cleanup

```bash
lando destroy -y
```
