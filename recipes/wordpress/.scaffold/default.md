# WordPress

Create the Lando services for WordPress with PHP, MariaDB, Composer, and
WP-CLI tooling. Starting the stock PHP service builds in mysqli,
checksum-verified WP-CLI, and a 512M memory limit for CLI and web requests.
The recipe does not download WordPress; install it after starting the stack. To run a subdomain network, follow the [WordPress multisite guide](https://lando.github.io/v4-preview/guides/recipes/wordpress-multisite/).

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

`--yes` uses PHP 8.4 and no Redis cache. Pass `--answer` to change those. PHP 8.6 is a valid `--answer=php=8.6`. The 512M memory limit and 100 MB upload limit come from Lando's stock PHP baseline (`10-lando-baseline.ini`). Change them under `ini:` on `appserver`, for example `lando app:config:set services.appserver.ini.upload_max_filesize 256M`, then run `lando restart`.

Pass `--answer=cron=true` at init to run due WP-Cron events every five minutes as `www-data`. Scheduled cron is off by default. During installation, after creating `wp-config.php`, run `lando wp config set DISABLE_WP_CRON true --raw` to stop page loads from spawning WP-Cron. After installation, `lando schedule:run wp-cron` runs the due events immediately.

`lando start` prints the app URL. `lando info` repeats it.

The Landofile declares `lando wp` and `lando composer`, plus two tasks that hand WP-CLI the URL Lando publishes for `appserver`, so you don't type it. `lando wp-install` runs `wp core install --url=<site URL>` with the options you add, such as `--title`. `lando wp-replace-url <old URL>` runs `wp search-replace` to point an imported database at the local address. Both read the URL from the last `lando start`, so they need a started app. `lando create-project <package>` creates a Composer-based WordPress project in the app root, as in [Run a Bedrock WordPress site](https://lando.github.io/v4-preview/guides/recipes/wordpress-bedrock/).

To remove containers and networks but keep named data volumes, run `lando destroy --keep-data`. Without `--keep-data`, Lando deletes those volumes, including any databases stored there. See [Keep data across stop, restart, and destroy](https://lando.github.io/v4-preview/guides/tutorial/app-lifecycle/#keep-data-across-stop-restart-and-destroy).

For the install steps and database hosts, see [Run the WordPress recipe](https://lando.github.io/v4-preview/guides/recipes/wordpress-workflow/).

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
