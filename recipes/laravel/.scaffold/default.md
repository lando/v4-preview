# Start a Laravel app

Create a Laravel development stack with PHP, Composer, Node 22, MariaDB,
PostgreSQL, SQLite or MySQL, optional Redis, an optional queue worker, and an optional scheduler job.
The recipe adds Artisan and npm tooling, but writes a Landofile rather than a Laravel
application.

Before you begin, install Lando and complete provider setup. For a new app,
run the initialization command from the directory that will contain it. If this
README is already in a generated app, skip the `lando init` and `cd` lines below. Run
the remaining app commands from that directory.

```sh
lando init --recipe laravel --name=my-laravel-app --yes
cd my-laravel-app
lando start
lando info
```

The named init creates `my-laravel-app/`. Change into it before app commands. `lando start` prints the app's HTTPS URL. `lando info` repeats it. HTTP requests redirect to HTTPS; set `scheme: both` on the route to serve plain HTTP too.

The recipe writes a Landofile, not a Laravel application. Create the Laravel
project in the app root with the bundled `create-project` tool. It stages
`laravel/laravel` outside the app root, moves it into place without overwriting
`.lando.yml`, installs `vendor` in place, and runs Laravel's own Composer
hooks in Composer's order:

```sh
lando create-project laravel/laravel
lando artisan --version
```

Pass `--no-scripts` to skip Laravel's Composer hooks and install scripts. The
same command accepts a version or constraint, for example
`lando create-project laravel/laravel "^12"`.

Then install and build the frontend. `lando npm` runs in the `node` service, a
`node:22` container that idles until you call it:

```sh
lando npm --version
lando npm install
lando npm run build
```

`public/build` lands in the shared `/app`, so Apache serves the built assets.
`node_modules` lives in a volume private to the `node` service.

`vendor` is part of your project directory, so your editor reads the same
packages PHP does. With `--answer=worker=true`, the recipe adds a worker that
runs `php artisan queue:work`. Its `from: appserver` setting shares the PHP
build, environment, and project directory, including `vendor` and `.env`.
Add extensions, packages, and environment variables to `appserver` once for both
services.

The worker uses `restart: unless-stopped`, so it comes back if it crashes later. Install Laravel before the first `lando start` when the worker is enabled. `lando create-project` starts `appserver` and the services it depends on, and leaves the worker down until that start. An exhausted healthcheck still fails start, even with this restart policy:

```sh
lando logs --service=worker
```

## Run the Laravel scheduler

Laravel's task scheduler needs `php artisan schedule:run` once a minute. That's a timed job, not a worker. In an existing app, set `recipe.options.scheduler` to `true` in `.lando.yml` and run `lando restart`. For a new app, pass the answer at init:

```sh
lando init --recipe laravel --name=my-laravel-app --yes --answer=scheduler=true
```

That adds a `laravel-scheduler` job to `appserver` that runs every minute as `www-data`, the user your site's PHP runs as, so files the job writes stay writable by the site. `lando schedule:list` shows the job and its next run. `lando schedule:run laravel-scheduler` runs it once right away.

To add the job to an existing app, keep the generated keys and add it to `appserver` in `.lando.yml`, then run `lando restart`:

```yaml
services:
  appserver:
    schedule:
      - name: laravel-scheduler
        every: "* * * * *"
        run: [php, /app/artisan, "schedule:run"]
        user: www-data
```

See [Run scheduled jobs](https://lando.github.io/v4-preview/guides/services/schedule/) for users, timezones, and logs.

## Choose stack options

`--yes` uses PHP 8.5, MariaDB 11.4, Composer 2, webroot `public`, no Redis, no worker, and no scheduler. Pass `--answer` to change those. After init, change an answer under `recipe.options` in `.lando.yml` and run `lando restart`. See [Change recipe options after init](https://lando.github.io/v4-preview/guides/recipes/recipe-options/). PHP 8.6 is a valid `--answer=php=8.6`.

| Option | Values | Default |
| --- | --- | --- |
| `database` | `mariadb:10.11`, `mariadb:11.4`, `mariadb:11.8`, `postgres:15` through `postgres:19`, `sqlite`, `mysql:8.0`, `mysql:8.4`, `mysql:9.7` | `mariadb:11.4` |

Lando keeps a block in `.env` with `DB_CONNECTION` for the chosen database. Each start
appends the block if `.env` has none, updates it in place if its values changed, and
leaves the file untouched otherwise. MariaDB, PostgreSQL, and MySQL also get host, port, database, and user
from the database service. The values live in `.env`, not in the container's environment,
so `phpunit.xml` can still send tests to another database. Add your own line below the
block to override one. The database password is the exception: Lando sets `DB_PASSWORD` in the
environment of `appserver` and the worker and never writes it to `.env`. See [Write service settings to a dotenv file](https://lando.github.io/v4-preview/guides/services/dotenv-files/).
Composer creates and migrates `database/database.sqlite` for SQLite.
Lando declares that file on `appserver` and omits the
database service. See [Use SQLite](https://lando.github.io/v4-preview/guides/recipes/laravel-workflow/#use-sqlite).

`--answer=redis=true` adds a `cache` service, the phpredis extension for `appserver` and the worker, and `REDIS_HOST=cache` in the `.env` block. See [Use Redis](https://lando.github.io/v4-preview/guides/recipes/laravel-workflow/#use-redis).

To choose a different stack, use this initialization command instead of the
default one above. Run it from the parent directory, not inside the app:

```sh
lando init --recipe laravel --name=my-laravel-app --yes \
  --answer=php=8.1 \
  --answer=database=postgres:18 \
  --answer=composer=2.7.7 \
  --answer=webroot=public \
  --answer=redis=true \
  --answer=worker=true \
  --answer=scheduler=true
```

To remove containers and networks but keep named data volumes, run `lando destroy --keep-data`. Without `--keep-data`, Lando deletes those volumes, including any databases stored there. See [Keep data across stop, restart, and destroy](https://lando.github.io/v4-preview/guides/tutorial/app-lifecycle/#keep-data-across-stop-restart-and-destroy).

For day-to-day tooling and DB/Redis hosts, see [Run the Laravel recipe](https://lando.github.io/v4-preview/guides/recipes/laravel-workflow/).

## 1. scaffold

```bash
lando init --recipe laravel --name=my-laravel-app --yes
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
lando init --recipe laravel --name=my-laravel-worker --yes --answer=php=8.1 --answer=database=postgres:18 --answer=composer=2.7.7 --answer=webroot=public --answer=redis=true --answer=worker=true --answer=scheduler=true
```

## 5. inspect

```bash
lando app:config --format=json
```

```bash
lando schedule:list --format=json
```

## 6. init

```bash
lando init --recipe laravel --name=laravel-sqlite --answer=database=sqlite --answer=worker=true --yes
```

## 7. inspect

## Cleanup

```bash
lando destroy -y
```
