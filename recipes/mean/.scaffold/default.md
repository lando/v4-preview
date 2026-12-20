# MEAN

Create and run an Express starter app with Node, MongoDB, npm tooling, and
optional Redis. Express is the fixed framework; this recipe has no framework
picker.

Before you begin, install Lando and complete provider setup. For a new app,
run the initialization command from the directory that will contain it. If this
README is already in a generated app, skip the `lando init` and `cd` lines below. Run
the remaining app commands from that directory.

```sh
lando init --recipe mean --name=my-mean-app --yes
cd my-mean-app
lando start
lando info
```

The named init creates `my-mean-app/`. Change into it before app commands. `--yes` uses Node lts, MongoDB, and no Redis. Pass `--answer` to change those.

Open the `api` URL from `lando info` in your browser to see the welcome page.
By default, `curl` gets `Hello from Lando` in plain text at the same URL.
To change the response, edit the `GET /` handler in `server.js` and run `lando restart`.

To choose a different stack, use this initialization command instead of the
default one above. Run it from the parent directory, not inside the app:

```sh
lando init --recipe mean --name=my-mean-app --yes \
  --answer=node=22 \
  --answer=redis=true
```

When `api` starts, it installs the dependencies in `package.json` with the project's package manager (npm for the scaffold), then runs the `start` script, `node server.js`, which serves on port `3000`. The install runs each time the `api` process starts. If it fails, the server never starts; `lando logs --service api` shows why. The scaffold reads `PORT`, which Lando derives from `port:` (default `3000`). An unequal or malformed authored `environment.PORT` fails planning; change `port:` instead. This recipe supplies a server command; the Node preset alone stays idle.

Use `lando npm` and `lando node` to run tooling inside `api`:

```sh
lando npm --version
lando node --version
```

To remove containers and networks but keep named data volumes, run `lando destroy --keep-data`. Without `--keep-data`, Lando deletes those volumes, including any databases stored there. See [Keep data across stop, restart, and destroy](https://lando.github.io/v4-preview/guides/tutorial/app-lifecycle/#keep-data-across-stop-restart-and-destroy).

## 1. scaffold

```bash
lando init --recipe mean --name=my-mean-app --yes
```

## 2. start

```bash
lando start
```

## 3. info

```bash
lando info
```

## 4. init

```bash
lando init --recipe mean --name=my-mean-redis --yes --answer=node=22 --answer=redis=true
```

## 5. inspect

```bash
lando app:config --format=json
```

## Cleanup

```bash
lando destroy -y
```
