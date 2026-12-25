# Symfony

Create the Lando services for Symfony with PHP, Composer, PostgreSQL,
MariaDB or MySQL, and optional Redis. The recipe adds Symfony console tooling, but does not
create the Symfony application.

Before you begin, install Lando and complete provider setup. For a new app,
run the initialization command from the directory that will contain it. If this
README is already in a generated app, skip the `lando init` and `cd` lines below. Run
the remaining app commands from that directory.

```sh
lando init --recipe symfony --name=my-symfony-app --yes
cd my-symfony-app
lando start
lando info
```

The named init creates `my-symfony-app/`. Change into it before app commands. `--yes` uses PHP 8.4, PostgreSQL 18, Composer 2, webroot `public`, and no Redis. Pass `--answer` to change those. After init, change an answer under `recipe.options` in `.lando.yml` and run `lando restart`. See [Change recipe options after init](https://lando.github.io/v4-preview/guides/recipes/recipe-options/). PHP 8.6 is a valid `--answer=php=8.6`.

Match your application's requirements when you choose PostgreSQL (15 through 19), MariaDB (10.11, 11.4, 11.8), or MySQL (8.0, 8.4, 9.7).
Pass `--answer=database=mysql:8.4` during `lando init`, or set `recipe.options.database` in `.lando.yml` later. Lando doesn't convert data between engines. A newer version of the same engine keeps its data.

To choose a different stack, use this initialization command instead of the
default one above. Run it from the parent directory, not inside the app:

```sh
lando init --recipe symfony --name=my-symfony-app --yes \
  --answer=php=8.5 \
  --answer=database=mariadb:11.4 \
  --answer=composer=2 \
  --answer=webroot=public \
  --answer=redis=true
```

`lando start` prints the app's HTTPS URL. `lando info` repeats it. HTTP requests redirect to HTTPS; set `scheme: both` on the route to serve plain HTTP too.

`appserver` starts with `DATABASE_URL` pointing at the `database` service you chose, with `serverVersion` and charset set. Doctrine reads `DATABASE_URL` directly, and Symfony's Dotenv never overrides a real environment variable, so the injected value wins over `.env`. The password comes from the database service's resolved credentials; `lando info` shows the user and database name and redacts the rest.

`--answer=redis=true` adds a `cache` service, loads the phpredis extension on `appserver`, and sets `REDIS_URL` there. See [Use Redis](https://lando.github.io/v4-preview/guides/recipes/symfony-workflow/#use-redis).

To remove containers and networks but keep named data volumes, run `lando destroy --keep-data`. Without `--keep-data`, Lando deletes those volumes, including any databases stored there. See [Keep data across stop, restart, and destroy](https://lando.github.io/v4-preview/guides/tutorial/app-lifecycle/#keep-data-across-stop-restart-and-destroy).

Create the Symfony application in the app root with the bundled `create-project` tool. It stages `symfony/skeleton` outside the app root, then moves it into place without overwriting `.lando.yml`. It installs `vendor` in place and runs the project's Composer hooks:

```sh
lando create-project symfony/skeleton
lando console --version
```

Pass a version or constraint as the second argument, and `--no-scripts` to skip the project's Composer hooks and install scripts.

## 1. scaffold

```bash
lando init --recipe symfony --name=my-symfony-app --yes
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
lando init --recipe symfony --name=my-symfony-mariadb --yes --answer=php=8.5 --answer=database=mariadb:11.4 --answer=composer=2 --answer=webroot=public --answer=redis=true
```

## 5. inspect

```bash
lando app:config --format=json
```

## Cleanup

```bash
lando destroy -y
```
