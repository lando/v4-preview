# Bedrock

Create the Lando services for a [Roots Bedrock](https://roots.io/bedrock/) WordPress site with PHP, MariaDB, Composer, and WP-CLI. The recipe writes the Landofile. Composer downloads Bedrock and WordPress.

Before you begin, install Lando and complete provider setup. For a new app,
run the initialization command from the directory that will contain it. If this
README is already in a generated app, skip the `lando init` and `cd` lines below. Run
the remaining app commands from that directory.

```sh
lando init --recipe bedrock --name=my-bedrock-app --yes
cd my-bedrock-app
lando create-project roots/bedrock
lando start
lando wp-install --title="My Site" --admin_user=admin --admin_email=admin@example.com --skip-email
```

WP-CLI prints the generated admin password once, so save it. `lando info` prints the app's HTTPS URL. Add `/wp/wp-admin/` to it to sign in. The router redirects HTTP requests to the same path and query on the published HTTPS port.

`--yes` uses PHP 8.4, no Redis cache, and no scheduled cron. Pass `--answer` to change those. After init, change an answer under `recipe.options` in `.lando.yml` and run `lando restart`. See [Change recipe options after init](https://lando.github.io/v4-preview/guides/recipes/recipe-options/). Bedrock needs PHP 8.3 or newer, so `--answer=php=8.2` is rejected.

Lando writes the database host, name, and user and `WP_ENV=development` into a block of `.env`. `DB_PASSWORD`, `WP_HOME`, and `WP_SITEURL` stay in the `appserver` environment, so the site URL always matches the one Lando publishes.

To choose a different stack, use this initialization command instead of the
default one above. Run it from the parent directory, not inside the app:

```sh
lando init --recipe bedrock --name=my-bedrock-cron --yes \
  --answer=php=8.3 \
  --answer=redis=true \
  --answer=cron=true
```

`--answer=cron=true` runs due WP-Cron events every five minutes and sets `DISABLE_WP_CRON` in `.env`, so page loads stop spawning them. `--answer=redis=true` adds a `cache` service. Both follow `recipe.options`, so you can switch them later without editing `.env`.

To set up an existing checkout, turn on permalinks, or add plugins, see [Run a Bedrock WordPress site](https://lando.github.io/v4-preview/guides/recipes/wordpress-bedrock/).

To remove containers and networks but keep named data volumes, run `lando destroy --keep-data`. Without `--keep-data`, Lando deletes those volumes, including any databases stored there. See [Keep data across stop, restart, and destroy](https://lando.github.io/v4-preview/guides/tutorial/app-lifecycle/#keep-data-across-stop-restart-and-destroy).

## 1. scaffold

```bash
lando init --recipe bedrock --name=my-bedrock-app --yes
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
lando init --recipe bedrock --name=my-bedrock-cron --yes --answer=php=8.3 --answer=redis=true --answer=cron=true
```

## 5. inspect

```bash
lando app:config --format=json
```

## Cleanup

```bash
lando destroy -y
```
