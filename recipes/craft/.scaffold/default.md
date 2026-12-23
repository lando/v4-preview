# Craft CMS

Create the Lando services for Craft CMS 5 with PHP, Composer, and MariaDB or MySQL.
The recipe writes the Landofile and a PHP memory limit file. Create the Craft
project in the app root after start.

Before you begin, install Lando and complete provider setup. For a new app,
run the initialization command from the directory that will contain it. If this
README is already in a generated app, skip the `lando init` and `cd` lines below. Run
the remaining app commands from that directory.

```sh
lando init --recipe craft --name=my-craft-app --yes
cd my-craft-app
lando start
lando info
```

`--yes` uses PHP 8.4, MariaDB 11.4, Composer 2, and webroot `web`. Pass `--answer` to change those. After init, change an answer under `recipe.options` in `.lando.yml` and run `lando restart`. See [Change recipe options after init](https://lando.github.io/v4-preview/guides/recipes/recipe-options/). PHP 8.6 is a valid `--answer=php=8.6`. Craft 5 needs PHP 8.2 or newer, so `--answer=php=8.1` is rejected.

Lando's stock PHP baseline gives the Craft CLI and web requests a 512M memory limit. To change it, set it under `ini:` on `appserver`, for example `lando app:config:set services.appserver.ini.memory_limit 1G`, then run `lando restart`.

After start, create Craft 5 from a terminal. `lando create-project` installs the starter in the app root and runs its Composer hooks, which start Craft's installer. Answer its prompts for the admin account and site name. Press Enter at `Site URL` to keep the URL Lando publishes:

```sh
lando create-project craftcms/craft "^5"
```

Lando writes database settings and development defaults into `.env`. `CRAFT_DB_PASSWORD` stays in the `appserver` environment. `PRIMARY_SITE_URL` is the URL Lando publishes for that service. To install without prompts, follow [Run a Craft CMS site](https://lando.github.io/v4-preview/guides/recipes/craft-workflow/#install-without-prompts).

To choose a different stack, use this initialization command instead of the
default one above. Run it from the parent directory, not inside the app:

```sh
lando init --recipe craft --name=my-craft-mysql --yes \
  --answer=php=8.2 \
  --answer=database=mysql:8.0 \
  --answer=composer=2.7.7 \
  --answer=webroot=web
```

`lando start` prints the app's HTTPS URL. `lando info` repeats it. HTTP requests redirect to HTTPS; set `scheme: both` on the route to serve plain HTTP too.

To remove containers and networks but keep named data volumes, run `lando destroy --keep-data`. Without `--keep-data`, Lando deletes those volumes, including any databases stored there. See [Keep data across stop, restart, and destroy](https://lando.github.io/v4-preview/guides/tutorial/app-lifecycle/#keep-data-across-stop-restart-and-destroy).

## 1. scaffold

```bash
lando init --recipe craft --name=my-craft-app --yes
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
lando init --recipe craft --name=my-craft-mysql --yes --answer=php=8.2 --answer=database=mysql:8.0 --answer=composer=2.7.7 --answer=webroot=web
```

## 5. inspect

```bash
lando app:config --format=json
```

## Cleanup

```bash
lando destroy -y
```
