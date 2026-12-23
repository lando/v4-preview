# WordPress

Create the Lando services for WordPress with PHP, MariaDB, Composer, and
WP-CLI tooling. Starting the stock PHP service builds in mysqli,
checksum-verified WP-CLI, and a 512M memory limit for CLI and web requests.
The recipe does not download WordPress. Install it after starting the app. To run a subdomain network, follow the [WordPress multisite guide](https://lando.github.io/v4-preview/guides/recipes/wordpress-multisite/).

The recipe publishes only HTTPS. The router redirects HTTP requests to the same path and query on the published HTTPS port.

Before you begin, install Lando and complete provider setup. For a new app,
run the initialization command from the directory that will contain it. If this
README is already in a generated app, skip the `lando init` and `cd` lines below. Run
the remaining app commands from that directory.

```sh
lando init --recipe wordpress --name=my-wordpress-app --yes
cd my-wordpress-app
lando start
lando wp --info
lando info
```

`--yes` uses PHP 8.4 and no Redis cache. Pass `--answer` to change those. After init, change an answer under `recipe.options` in `.lando.yml` and run `lando restart`. See [Change recipe options after init](https://lando.github.io/v4-preview/guides/recipes/recipe-options/). PHP 8.6 is a valid `--answer=php=8.6`. The 512M memory limit and 100 MB upload limit come from Lando's stock PHP baseline (`10-lando-baseline.ini`). Change them under `ini:` on `appserver`, for example `lando app:config:set services.appserver.ini.upload_max_filesize 256M`, then run `lando restart`.

Page loads trigger WP-Cron by default. To run due events every five minutes as `www-data` instead, set `recipe.options.cron` to `true` in `.lando.yml` and run `lando restart`. You can also pass `--answer=cron=true` at init. With the schedule enabled, `lando schedule:run wp-cron` runs due events immediately.

`lando wp-config` makes `wp-config.php` read `DISABLE_WP_CRON` from the environment. Switch `cron` back to `false` and restart to let page loads trigger WP-Cron again. You don't need to recreate `wp-config.php`.

`lando start` prints the app URL. `lando info` repeats it.

To install WordPress on the started app:

```sh
lando wp core download
lando wp-config
lando wp-install --title="My Site" --admin_user=admin --admin_email=admin@example.com --skip-email
```

WP-CLI prints the generated admin password once, so save it. `lando wp-config` creates `wp-config.php` with the app's database settings and site URL. `lando wp-install` runs `wp core install --url=<site URL>` with the options you add, such as `--title`. `lando wp-replace-url <old URL>` runs `wp search-replace` to point an imported database at the local address. Both read the URL from the last `lando start`, so they need a started app. For a Composer-managed WordPress site, use the [`bedrock` recipe](https://lando.github.io/v4-preview/recipes/bedrock/).

To remove containers and networks but keep named data volumes, run `lando destroy --keep-data`. Without `--keep-data`, Lando deletes those volumes, including any databases stored there. See [Keep data across stop, restart, and destroy](https://lando.github.io/v4-preview/guides/tutorial/app-lifecycle/#keep-data-across-stop-restart-and-destroy).

For permalinks, imports, and existing sites, see [Run the WordPress recipe](https://lando.github.io/v4-preview/guides/recipes/wordpress-workflow/).

## 1. scaffold

```bash
lando init --recipe wordpress --name=my-wordpress-app --yes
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
