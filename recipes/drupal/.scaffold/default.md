# Drupal

Create a Drupal stack with PHP, a database, Composer, and Drush tooling.
The first `lando start` downloads the Drupal project and project-local Drush.

Before you begin, install Lando and complete provider setup. For a new app,
run the initialization command from the directory that will contain it. If this
README is already in a generated app, skip the `lando init` and `cd` lines below. Run
the remaining app commands from that directory.

```sh
lando init --recipe drupal --name=my-drupal-app --yes
cd my-drupal-app
lando start
lando info
```

`lando start` prints the app's HTTPS URL. `lando info` repeats it. HTTP requests redirect to HTTPS; set `scheme: both` on the route to serve plain HTTP too.

Confirm project-local Drush after start:

```sh
lando drush --version
```

`lando dr` runs Drupal core's CLI, including Drush commands if you've upgraded to Drush 15. See [Run Drupal core's dr CLI](https://lando.github.io/v4-preview/guides/recipes/drupal-workflow/#run-drupal-cores-dr-cli).

The first start also installs Drupal Coder and PHPStan and writes `phpcs.xml.dist` and `phpstan.neon.dist`, so `lando phpcs`, `lando phpcbf`, and `lando phpstan` check your custom modules and themes. See [Lint PHP](https://lando.github.io/v4-preview/guides/recipes/drupal-workflow/#lint-php).

## Choose stack options

`--yes` uses Drupal 11, PHP 8.4, Apache, MariaDB 11.4, Composer 2, and webroot `web`. Pass `--answer=webroot=docroot` to use `docroot/` instead. A new scaffold needs one directory name. For Drupal 11, pass `--answer=testing=true` to set up PHPUnit and Chrome. After init, change an answer under `recipe.options` in `.lando.yml` and run `lando restart`. See [Change recipe options after init](https://lando.github.io/v4-preview/guides/recipes/recipe-options/).

To scaffold Drupal 12, pass `--answer=drupal=12`. Drupal 12 needs PHP 8.5 or newer (init selects PHP 8.5 automatically unless you choose 8.5 or 8.6) and, if you choose PostgreSQL, version 18 or newer; it rejects the `postgres:16` and `postgres:17` choices. Init rejects incompatible PHP or PostgreSQL answers before writing `.lando.yml`. The scaffold installs Drush `14.x-dev` so you can still run `site:install`, sets Composer's `minimum-stability` to `dev`, and defaults `prefer-stable` to `true`.

To choose a different stack, use this initialization command instead of the
default one above. Run it from the parent directory, not inside the app:

```sh
lando init --recipe drupal --name=my-drupal-app --yes \
  --answer=php=8.5 \
  --answer=webserver=nginx \
  --answer=database=postgres:18 \
  --answer=composer=2 \
  --answer=drupal=12
```

To remove containers and networks but keep named data volumes, run `lando destroy --keep-data`. Without `--keep-data`, Lando deletes those volumes, including any databases stored there. See [Keep data across stop, restart, and destroy](https://lando.github.io/v4-preview/guides/tutorial/app-lifecycle/#keep-data-across-stop-restart-and-destroy).

To run project-local Drush cron hourly as `www-data`, pass `--answer=cron=true` at init, or set `recipe.options.cron` to `true` in `.lando.yml` and run `lando restart`. Scheduled cron is off by default. After installing Drupal, `lando schedule:run drupal-cron` runs the job once. Successful hourly runs keep Drupal's last cron timestamp within the default three-hour Automated Cron interval.

For day-to-day tooling and database hosts, see [Run the Drupal recipe](https://lando.github.io/v4-preview/guides/recipes/drupal-workflow/).

## 1. init

```bash
lando init --recipe drupal --name=my-drupal-app --yes
```

## 2. start

```bash
lando start
```

## 3. check-drush

```bash
lando drush --version
```

## 4. init

```bash
lando init --recipe drupal --name=my-drupal-nginx --yes --answer=php=8.5 --answer=webserver=nginx --answer=database=postgres:18 --answer=composer=2 --answer=drupal=12
```

## 5. inspect

```bash
lando app:config --format=json
```

## Cleanup

```bash
lando destroy -y --volumes
```
