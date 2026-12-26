# laravel

Use this recipe for Laravel with PHP 8.1-8.6, Composer, Node 22 for Vite,
and MariaDB, PostgreSQL, SQLite or MySQL. You can also add Redis and a PHP CLI queue worker.
The recipe configures the stack; create the Laravel application afterward.

## Host prerequisites

- Lando v4 install with `provider-lando` or `provider-docker`.

## Bootstrapping the codebase

The recipe writes a Landofile only. After `lando start`, run
`lando create-project laravel/laravel`. It stages the skeleton outside the app
root, promotes it without overwriting `.lando.yml`, installs `vendor` in place,
and runs Laravel's own `post-root-package-install` and
`post-create-project-cmd` hooks in Composer's order. Pass `--no-scripts` to
skip those hooks and install scripts. With a queue worker, run `lando create-project`
before that start. Tooling starts only its target and that service's dependencies,
so the worker stays down until the code exists. Then build the frontend with
`lando npm install` and `lando npm run build`. `node_modules`
stays in the `node` service's volume; `public/build` lands in the shared `/app`.

`vendor` is project content in the app mount, so every PHP service that mounts
the app shares it, including `worker` when that option is true. The recipe
authors no `appMount` entries for it.
`restart: unless-stopped` brings the worker back if it crashes later.

## Generated services

- `appserver`: `php:<8.1-8.6>`, app-relative webroot `public`.
- `database` defaults to `mariadb:11.4`. Choose MariaDB (10.11, 11.4, 11.8), PostgreSQL (15 through 19), or MySQL (8.0, 8.4, 9.7).
- With `database=sqlite`, no database service is generated. `appserver` declares
  `sqlite.path: database/database.sqlite` beneath its `/app` mount. Composer
  creates and migrates this file when it creates the Laravel project.
- `cache`: `redis`, only when prompt `redis` answers `true`. `appserver` and `worker` then get
  the phpredis extension and `REDIS_HOST=cache` in the `.env` block.
- `node`: `node:22`, no `command`, so it idles until
  `lando npm` runs. It shares the app root at `/app` (sources, lockfiles,
  `public/build`) with the PHP services; the Node service type excludes
  `node_modules`, which puts it in a service-private named volume.
- `worker`: additional `php:<version>` with `via: cli` running
  `php artisan queue:work` with `restart: unless-stopped` when prompt `worker` answers `true`.

## Generated tooling

The appserver and worker keep their database settings in a fenced block of the
app's `.env` (the service-level `dotenv` field), not in the container environment:
`DB_CONNECTION` (`mysql`, `pgsql`, or `sqlite`), and for MariaDB, PostgreSQL, and MySQL
`DB_HOST`, `DB_PORT`, `DB_DATABASE`, and `DB_USERNAME` from the database service's
planned port and credentials. `DB_PASSWORD` stays a runtime binding in the service
environment, because a `creds.password` secret reference cannot be written to disk;
a stock `phpunit.xml` never sets it, so tests inherit the password but not the
development database. A missing `.env` starts from `.env.example`. Because Laravel
reads the other values from `.env`, a test runner that sets its own `DB_*` (a stock
`phpunit.xml`) wins and never inherits the development database. SQLite sets only
`DB_CONNECTION` and has no database dependency.

- `lando artisan`: Laravel Artisan, through `:php-local`, from any directory in the app.
- `lando composer`: Composer.
- `lando create-project <package> [<version>]`: Stage a Composer project (for example `laravel/laravel`) outside the app root, and promote it into `/app` without overwriting `.lando.yml`. If `.env` holds only Lando's settings block, put `.env.example` above it. Then run the root package's `post-root-package-install` hook, `composer install`, and its `post-create-project-cmd` hook, in that order. `--no-scripts` skips both hooks and install scripts.
- `lando npm`: npm inside the `node` service.

The container helper mounts `lando-create-project` on the service PATH, so this recipe declares the task rather than the program; disabling Composer removes the tool entry.
