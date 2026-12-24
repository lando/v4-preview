# MEAN

Create and run an Express starter app with Node, MongoDB, npm tooling, and
optional Redis. Express is the fixed framework; this recipe has no framework
picker.

Before you begin, install Lando and complete provider setup.

For a new Express project, run `lando create mean my-mean-app --yes` from the parent directory. Then enter `my-mean-app` and run `lando start`. For Node 22 and Redis, add `--answer=node=22 --answer=redis=true` to the create command, or set them under `recipe.options` in `.lando.yml` later and run `lando restart`. Already have an app? Run `lando init . --recipe mean --yes` in its root to add the Landofile without replacing your app files.

The `node` option accepts `lts`, `22`, `24`, or `26`. The default is `lts`.

Open the `api` HTTPS URL from `lando info` in your browser to see the welcome page.
By default, `curl` gets `Hello from Lando` in plain text at the same URL.
HTTP requests redirect to HTTPS; set `scheme: both` on the route to serve plain HTTP too.
To change the response, edit the `GET /` handler in `server.js` and run `lando restart`.

When `api` starts, it installs the dependencies in `package.json` with the project's package manager (npm for the scaffold), then runs the `start` script, `node server.js`, which serves on port `3000`. The install runs each time the `api` process starts. If it fails, the server never starts; `lando logs --service api` shows why. The scaffold reads `PORT`, which Lando derives from `port:` (default `3000`). An unequal or malformed authored `environment.PORT` fails planning; change `port:` instead. This recipe supplies a server command; the Node preset alone stays idle.

Use `lando npm` and `lando node` to run tooling inside `api`:

```sh
lando npm --version
lando node --version
```

To remove containers and networks but keep named data volumes, run `lando destroy --keep-data`. Without `--keep-data`, Lando deletes those volumes, including any databases stored there. See [Keep data across stop, restart, and destroy](https://lando.github.io/v4-preview/guides/tutorial/app-lifecycle/#keep-data-across-stop-restart-and-destroy).

## 1. scaffold

```bash
lando create mean my-mean-app --yes
```

```sh
cd my-mean-app
```

## 2. start

```bash
lando start
```

## 3. info

```bash
lando info
```

## 4. scaffold

```bash
lando create mean my-mean-redis --yes --answer=node=22 --answer=redis=true
```

```sh
cd my-mean-redis
```

## 5. inspect

```bash
lando app:config --format=json
```

## Cleanup

```bash
lando destroy -y
```
