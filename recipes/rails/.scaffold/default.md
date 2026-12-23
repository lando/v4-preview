# Start a Rails project

Create a Rails development stack with PostgreSQL or SQLite, Redis, and `rails`,
`bundle`, and `rake` tooling. The recipe writes a Landofile and a minimal
Gemfile; create the Rails project and install its dependencies before running
the server.

Before you begin, install Lando and complete provider setup. For a new app,
run the initialization command from the directory that will contain it. If this
README is already in a generated app, skip the `lando init` and `cd` lines below. Run
the remaining app commands from that directory.

```sh
lando init --recipe rails --name=my-rails-app --yes
cd my-rails-app
lando start
lando info
```

The named init creates `my-rails-app/`. Change into it before app commands.
`lando start` keeps the web container running for project setup; it does not
start a Rails server. Generate Rails with the PostgreSQL adapter below.
`--force` replaces the recipe's minimal Gemfile with generated application files,
so run these commands only in a new app:

```sh
lando rails new . --database=postgresql --force
lando rails db:prepare
lando rails server -b 0.0.0.0
```

Rails adds `pg` to the application's Gemfile.
Open the HTTPS route shown by `lando info` after the server starts. HTTP requests redirect to HTTPS; set `scheme: both` on the route to serve plain HTTP too.

| Option | Values | Default |
| --- | --- | --- |
| `database` | `postgres`, `sqlite` | `postgres` |

With `--answer=database=sqlite`, generate Rails with `--database=sqlite3`
instead. Rails adds the `sqlite3` gem and uses `storage/development.sqlite3`.
Lando declares that file on `web` and omits the database service. SQLite uses the
generated `config/database.yml`; the recipe does not set `PG*` or `DATABASE_URL`
variables for it.
See [Use SQLite](https://lando.github.io/v4-preview/guides/recipes/rails-workflow/#use-sqlite).

The generated Landofile keeps `framework: rails` and writes `webroot: public`, port `3000`, and `RAILS_LOG_TO_STDOUT: "true"` on `web`. It leaves `RAILS_ENV` unset so Rails defaults to `development` while tests select `test`. Edit those fields directly. `port:` sets the endpoint and `PORT`; the Rails preset defaults `BINDING=0.0.0.0`. `rails server` reads both, so it needs no bind flags. An authored `PORT` must equal the planned port or planning fails; `BINDING` remains overridable. `webroot` is Ruby service context, not Rails server configuration.

After start, run app tooling inside the web service:

```sh
lando rails
lando bundle
lando rake
```

`lando rake` runs the Rake your app's bundle locks. Once `rails new` has written `Gemfile.lock`, it goes through `bundle exec`, so `lando rake db:migrate` uses the same Rake version as the app. Before that, with only the recipe's minimal Gemfile, it runs the image's own Rake. `lando rails` and `lando bundle` run those commands directly.

With PostgreSQL, `web` starts with libpq variables (`PGHOST`, `PGPORT`, `PGUSER`, and `PGPASSWORD`) pointing at the `database` service and `REDIS_URL` pointing at `cache`, while `database` uses `creds.database: app_development`. Because `DATABASE_URL` stays unset, `config/database.yml` keeps `app_development` for development and `app_test` for tests, so `lando rails db:prepare`, `lando rails test`, and `lando psql` work without a `database.yml` edit. `PGUSER`, `PGPASSWORD`, and `PGPORT` follow an authored `creds:` block or `port:` on `database`. A `creds.password` written as a `${secret:...}` reference resolves when `web` is created, never into the plan. `lando info` shows the user and database name (`app_development`) and redacts non-default or secret passwords; the published development default (`lando`) prints as-is.

To remove containers and networks but keep named data volumes, run `lando destroy --keep-data`. Without `--keep-data`, Lando deletes those volumes, including any databases stored there. See [Keep data across stop, restart, and destroy](https://lando.github.io/v4-preview/guides/tutorial/app-lifecycle/#keep-data-across-stop-restart-and-destroy).

For day-to-day tooling and DB/Redis hosts, see [Run the Rails recipe](https://lando.github.io/v4-preview/guides/recipes/rails-workflow/). For test database isolation, see [Run Rails tests](https://lando.github.io/v4-preview/guides/recipes/rails-testing/).

## Choose Redis persistence

Redis keeps data across restarts by default. For disposable caches, set `persist: false` on your Redis service and rebuild. That disables its durable data store, AOF, and RDB snapshots. Don't use it for queues or data you need to keep.

Set `creds.password` on the same service to require authentication. Configure your Rails Redis client with the matching password; `lando redis-cli` authenticates automatically. Verify the change with `lando redis-cli ping` after `lando rebuild`. See [Add Redis](https://lando.github.io/v4-preview/guides/services/redis/) for persistence, port, and restart checks.

## 1. scaffold

```bash
lando init --recipe rails --name=my-rails-app --yes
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
lando init --recipe rails --name=rails-sqlite --answer=database=sqlite --yes
```

## 6. inspect

## Cleanup

```bash
lando destroy -y
```
