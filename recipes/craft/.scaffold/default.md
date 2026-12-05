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

`--yes` uses PHP 8.4, MariaDB 11.4, Composer 2, and webroot `web`. Pass `--answer` to change those. PHP 8.6 is a valid `--answer=php=8.6`. Craft 5 needs PHP 8.2 or newer, so `--answer=php=8.1` is rejected.

The generated `.lando/php/craft.ini` sets a 512M PHP memory limit for the Craft CLI and web requests. Edit that file to change the limit.

After start, create Craft 5. `--no-scripts` skips the starter's Composer hooks, which would start its interactive installer:

```sh
lando create-project craftcms/craft "^5" --no-scripts
```

Rename `composer.json.default` to `composer.json` in the app root. Then run `lando craft-install` and pass email, username, password, and site name. Lando writes database settings and development defaults into `.env`. `CRAFT_DB_PASSWORD` stays in the `appserver` environment. `PRIMARY_SITE_URL` is the URL Lando publishes for that service.

To choose a different stack, use this initialization command instead of the
default one above. Run it from the parent directory, not inside the app:

```sh
lando init --recipe craft --name=my-craft-mysql --yes \
  --answer=php=8.2 \
  --answer=database=mysql:8.0 \
  --answer=composer=2.7.7 \
  --answer=webroot=web
```

`lando start` prints the app URL. `lando info` repeats it.

`lando destroy -y` removes the app containers and networks and keeps its named volumes. See [Keep data across stop, restart, and destroy](https://aaronfeledy.github.io/core4/guides/tutorial/app-lifecycle/#keep-data-across-stop-restart-and-destroy).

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
