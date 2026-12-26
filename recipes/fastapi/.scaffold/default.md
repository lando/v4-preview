# FastAPI

Create the Lando services for FastAPI with Python, PostgreSQL, and Redis.
The recipe does not create application files or install dependencies. Start
the services first, then install dependencies and run your application.

Before you begin, install Lando and complete provider setup. For a new app,
run the initialization command from the directory that will contain it. If this
README is already in a generated app, skip the `lando init` and `cd` lines below. Run
the remaining app commands from that directory.

```sh
lando init --recipe fastapi --name=my-fastapi --yes
cd my-fastapi
lando start
lando info
```

The named init creates `my-fastapi/`. Change into it before app commands. FastAPI declares no recipe options, so `--yes` gives you the whole stack and there is nothing to `--answer`. An undeclared `--answer` makes initialization fail.

The scaffold writes only `.lando.yml`. It declares a `web` service on `python:3.12` with the `fastapi` framework on port 8000, a `database` service on `postgres`, and a `cache` service on `redis`. The `web` service waits on both.

The Python service supplies an active `/app/.venv` for `lando pip`, `lando uvicorn`, and commands inside `web`. Its packages survive restart and rebuild. Add `.venv/` to `.gitignore` and keep `requirements.txt` in git so you can install the same dependencies on a fresh clone.

The default process keeps `web` alive without serving an app. On a fresh clone, `lando start` installs `requirements.txt`; after changing it in a running app, run `lando restart`. The recipe creates no application skeleton. `port:` sets the endpoint and `PORT` / `UVICORN_PORT` (default `8000`); the FastAPI preset sets `UVICORN_HOST=0.0.0.0`. Uvicorn CLI reads those variables, so it needs no bind flags. Authored port variables must equal the planned port or planning fails; host defaults remain overridable. Serve your app with the generated tooling:

```sh
lando uvicorn app.main:app --reload
```

Use an existing `requirements.txt`, or install FastAPI and uvicorn with `lando pip install fastapi 'uvicorn[standard]'`, then save the project-installed versions with `lando pip freeze --local > requirements.txt`.

`lando start` prints the app URL at `https://<app-name>.lndo.site`. `lando info` repeats it. HTTP requests redirect to HTTPS; set `scheme: both` on the route to serve plain HTTP too. The URL answers only once your app is serving.

To remove containers and networks but keep named data volumes, run `lando destroy --keep-data`. Without `--keep-data`, Lando deletes those volumes, including any databases stored there. See [Keep data across stop, restart, and destroy](https://lando.github.io/v4-preview/guides/tutorial/app-lifecycle/#keep-data-across-stop-restart-and-destroy).

For day-to-day tooling, Postgres/Redis hosts, and serving on every start, see [Run the FastAPI recipe](https://lando.github.io/v4-preview/guides/recipes/fastapi-workflow/).

## 1. scaffold

```bash
lando init --recipe fastapi --name=my-fastapi --yes
```

## 2. start

```bash
lando start
```

## 3. info

```bash
lando info
```

## Cleanup

```bash
lando destroy -y
```
