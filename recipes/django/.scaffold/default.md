# Start a Django project

Create a Django development stack with Python, PostgreSQL or SQLite, Redis, and an
optional Celery worker. The recipe writes `.lando.yml`, not a Django project.
Starting the stack keeps the web container available for setup; it does not
start the Django server.

Before you begin, install Lando and complete provider setup. For a new app,
run the initialization command from the directory that will contain it. If this
README is already in a generated app, skip the `lando init` and `cd` lines below. Run
the remaining app commands from that directory.

```sh
lando init --recipe django --name=my-django --yes
cd my-django
lando start
lando info
```

The named init creates `my-django/`. Change into it before app commands. `--yes` skips the Celery worker. Pass `--answer` to add it. After init, change an answer under `recipe.options` in `.lando.yml` and run `lando restart`. See [Change recipe options after init](https://lando.github.io/v4-preview/guides/recipes/recipe-options/).

To choose a different stack, use this initialization command instead of the
default one above. Run it from the parent directory, not inside the app:

```sh
lando init --recipe django --name=my-django --yes \
  --answer=celery=true
```

| Option | Values | Default |
| --- | --- | --- |
| `database` | `postgres`, `sqlite` | `postgres` |
| `celery` | `true`, `false` | `false` |

The scaffold writes only `.lando.yml`. It declares a `web` service on `python:3.12` with the `django` framework on port 8000, a `database` service on `postgres`, and a `cache` service on `redis` that `web` waits on.

Answer `celery=true` to add a worker that runs `celery -A config worker --loglevel=info`.
Change `-A config` in `services.worker.command` if your Django package has another name.
With `from: web`, the worker shares the build, environment, and `/app/.venv` with
`web` but gets no route. Add packages and environment variables to `web`, not to
`worker`. On a fresh clone, `lando start` installs `requirements.txt` for both
services. After editing it in a running app, run `lando restart`.

Python has no default healthcheck; add `healthcheck:` if start should wait for your application to serve requests. The Celery worker uses `restart: unless-stopped`, so it comes back if it crashes later. Install Django and Celery with `lando pip` before the first `lando start`. That command starts `web` and the services it depends on, and leaves the worker down until the project exists. An exhausted healthcheck still fails start regardless of restart policy. Check the worker with:

```sh
lando logs --service=worker
```

Two tooling commands ship with the Landofile, both running inside the `web` service:

```sh
lando django migrate
lando pip freeze --local > requirements.txt
```

`lando django` wraps `python manage.py`. Run `lando django test` for Django's test runner, or `lando django runserver 0.0.0.0:8000` after creating your project and installing its dependencies to serve it through the proxy.

`web` (and `worker`, if you added it) starts with `DATABASE_URL` for the chosen
database and `REDIS_URL` pointing at `cache`. Parse `DATABASE_URL` with
`dj-database-url` in `settings.py` without hard-coding a host or password.
PostgreSQL uses the `database` service. SQLite omits that service and
uses `sqlite:////app/db.sqlite3` at the app root, matching Django's
`BASE_DIR / "db.sqlite3"` after `django-admin startproject config .` creates
`config/settings.py`. See [Use SQLite](https://lando.github.io/v4-preview/guides/recipes/django-workflow/#use-sqlite).

Neither the recipe nor `framework: django` exports `DJANGO_SETTINGS_MODULE`, so `manage.py`, `pytest.ini`, and `config/celery.py` choose your settings module. `port:` on `web` sets the endpoint and `PORT` (default `8000`). Django `runserver` does not read `PORT`, so keep the `0.0.0.0:8000` argument aligned with `port:`. An authored `environment.PORT` must equal the planned port or planning fails; change `port:` instead.

`lando start` keeps the web container running for project setup; it does not start Django's server. The HTTPS route from `lando info` reaches your app only while the server is running. Before you sign in to the admin or submit a form, set `ALLOWED_HOSTS` and `SECURE_PROXY_SSL_HEADER` as shown in [Run the Django recipe](https://lando.github.io/v4-preview/guides/recipes/django-workflow/#connect-django-to-postgres-and-redis). HTTP requests redirect to HTTPS; set `scheme: both` on the route to serve plain HTTP too.

To remove containers and networks but keep named data volumes, run `lando destroy --keep-data`. Without `--keep-data`, Lando deletes those volumes, including any databases stored there. See [Keep data across stop, restart, and destroy](https://lando.github.io/v4-preview/guides/tutorial/app-lifecycle/#keep-data-across-stop-restart-and-destroy).

For the day-to-day path (`django-admin`, `DATABASE_URL` in settings, `runserver` bind), see [Run the Django recipe](https://lando.github.io/v4-preview/guides/recipes/django-workflow/).

## 1. scaffold

```bash
lando init --recipe django --name=my-django --yes
```

## 2. inspect-config

```bash
lando app:config --format=json
```

## 3. start

```bash
lando start
```

## 4. info

```bash
lando info
```

## 5. init

```bash
lando init --recipe django --name=my-django-celery --yes --answer=celery=true
```

## 6. inspect

```bash
lando app:config --format=json
```

## 7. init

```bash
lando init --recipe django --name=django-sqlite --answer=database=sqlite --answer=celery=true --yes
```

## 8. inspect

## Cleanup

```bash
lando destroy -y
```
