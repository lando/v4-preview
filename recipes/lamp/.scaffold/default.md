# LAMP

Create a PHP development stack with Apache and MariaDB or MySQL. Add your
application files to the configured webroot after creating the stack.

Before you begin, install Lando and complete provider setup. For a new app,
run the initialization command from the directory that will contain it. If this
README is already in a generated app, skip the `lando init` and `cd` lines below. Run
the remaining app commands from that directory.

```sh
lando init --recipe lamp --name=my-lamp-app --yes
cd my-lamp-app
lando start
lando info
```

`--yes` uses PHP 8.5, MariaDB 11.4, Composer 2, and webroot `.`. Pass `--answer` to change those. After init, change an answer under `recipe.options` in `.lando.yml` and run `lando restart`. See [Change recipe options after init](https://lando.github.io/v4-preview/guides/recipes/recipe-options/). PHP 8.6 is a valid `--answer=php=8.6`.

Match your application's requirements when you choose MariaDB (10.11, 11.4, 11.8) or MySQL (8.0, 8.4, 9.7).
Pass `--answer=database=mysql:9.7` during `lando init`, or set `recipe.options.database` in `.lando.yml` later. Lando doesn't convert data between engines. A newer version of the same engine keeps its data.

The generated `appserver` sets `allowOverride: true`, so Apache reads your
application's `.htaccess` rules. Set it to `false` in `.lando.yml` if your app
should ignore those files.

To choose a different stack, use this initialization command instead of the
default one above. Run it from the parent directory, not inside the app:

```sh
lando init --recipe lamp --name=my-lamp-app --yes \
  --answer=php=8.1 \
  --answer=database=mysql:8.0 \
  --answer=composer=2.7.7 \
  --answer=webroot=public
```

`lando start` prints the app's HTTPS URL. `lando info` repeats it. HTTP requests redirect to HTTPS; set `scheme: both` on the route to serve plain HTTP too.

To add a Composer project to an initialized app, run `lando create-project <package> [<version>]`. It stages the package outside the app root, then moves it into the mounted `/app` without overwriting `.lando.yml` or files you added. It fills empty mounted directories such as `vendor`, installs dependencies in place, and runs the project's Composer hooks. Pass `--no-scripts` to skip those hooks and install scripts:

```sh
lando create-project typo3/cms-base-distribution "^14"
lando composer show typo3/cms-core
```

Continue with [Run TYPO3 on LAMP](https://lando.github.io/v4-preview/guides/recipes/typo3-workflow/)
for application configuration and verification, or follow
[Run a Craft CMS site](https://lando.github.io/v4-preview/guides/recipes/craft-workflow/)
to create a Craft project with the Craft recipe. Laravel has its own
[recipe](https://lando.github.io/v4-preview/recipes/laravel/).

To remove containers and networks but keep named data volumes, run `lando destroy --keep-data`. Without `--keep-data`, Lando deletes those volumes, including any databases stored there. See [Keep data across stop, restart, and destroy](https://lando.github.io/v4-preview/guides/tutorial/app-lifecycle/#keep-data-across-stop-restart-and-destroy).

For day-to-day tooling, Apache PHP, and database hosts, see [Run the LAMP recipe](https://lando.github.io/v4-preview/guides/recipes/lamp-workflow/).

## 1. scaffold

```bash
lando init --recipe lamp --name=my-lamp-app --yes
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
lando init --recipe lamp --name=my-lamp-mysql --yes --answer=php=8.1 --answer=database=mysql:8.0 --answer=composer=2.7.7 --answer=webroot=public
```

## 5. inspect

```bash
lando app:config --format=json
```

## Cleanup

```bash
lando destroy -y
```
