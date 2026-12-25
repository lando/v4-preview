# LEMP

Create a PHP development stack with nginx, PHP-FPM, and MariaDB. Put your
`index.php` in the project root so nginx has an application to serve.

Before you begin, install Lando and complete provider setup. For a new app,
run the initialization command from the directory that will contain it. If this
README is already in a generated app, skip the `lando init` and `cd` lines below. Run
the remaining app commands from that directory.

```sh
lando init --recipe lemp --name=my-lemp-app --yes
cd my-lemp-app
lando start
lando info
```

`--yes` uses PHP 8.4. Pass `--answer` to change that. After init, change an answer under `recipe.options` in `.lando.yml` and run `lando restart`. See [Change recipe options after init](https://lando.github.io/v4-preview/guides/recipes/recipe-options/). PHP 8.6 is a valid `--answer=php=8.6`.

`lando start` prints the app's HTTPS URL. `lando info` repeats it. HTTP requests redirect to HTTPS; set `scheme: both` on the route to serve plain HTTP too.

To add a Composer project to an initialized app, run `lando create-project <package> [<version>]`. It stages the package outside the app root, then moves it into the mounted `/app` without overwriting `.lando.yml` or files you added. It fills empty mounted directories, installs dependencies in place, and runs the project's Composer hooks. Pass `--no-scripts` to skip those hooks and install scripts.

The `web` service serves `/app` through nginx and sends PHP requests to
`appserver` on its internal PHP-FPM port. Both services use `.` as the webroot, resolving to the app mount at `/app`.
Put your `index.php` in the project root. `appserver` remains the primary service
for PHP and Composer tooling; it does not expose a separate HTTP route.

To remove containers and networks but keep named data volumes, run `lando destroy --keep-data`. Without `--keep-data`, Lando deletes those volumes, including any databases stored there. See [Keep data across stop, restart, and destroy](https://lando.github.io/v4-preview/guides/tutorial/app-lifecycle/#keep-data-across-stop-restart-and-destroy).

For day-to-day tooling, PHP-FPM behind nginx, and database hosts, see [Run the LEMP recipe](https://lando.github.io/v4-preview/guides/recipes/lemp-workflow/).

## 1. scaffold

```bash
lando init --recipe lemp --name=my-lemp-app --yes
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
