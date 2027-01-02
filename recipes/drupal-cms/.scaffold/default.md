# Start a Drupal CMS app

Start and install a Drupal CMS site. You need Lando installed and provider
setup complete.

If this README is inside a generated Drupal CMS app, run these commands from
that app directory:

```sh
lando start
lando info
```

To create a new app, run `lando init` from its parent directory, then enter the directory it creates:

```sh
lando init --recipe drupal-cms --name=my-drupal-cms-app --yes
cd my-drupal-cms-app
lando start
lando info
```

`lando start` scaffolds Drupal CMS on first start and prints the app's HTTPS URL. `lando info` repeats it. HTTP requests redirect to HTTPS; set `scheme: both` on the route to serve plain HTTP too.

The scaffold installs Git in `appserver` and pins the upstream SVG Image security patch from [merge request 65](https://git.drupalcode.org/project/svg_image/-/merge_requests/65) at commit `c788b1e2f2be29f62c9812b2b0558472afa61d6d`. This is a `3.x-dev` development build, not a tagged release. It lets Drupal CMS use the fixed `enshrined/svg-sanitize` 1.0 release without ignoring security advisories. The source pin and its package metadata stay in your `composer.json` and `composer.lock`; a mismatch or failed audit stops scaffolding before it touches your app. The audit follows Composer's own `COMPOSER_POLICY_ADVISORIES_BLOCK` setting: with `"0"` in the `appserver` environment, it ignores advisories and still stops on malware.

After start, install the site:

```sh
lando drupal-cms-install
```

Drush comes from the project's Composer manifest:

```sh
lando drush --version
lando drush user:login --no-browser
```

The first start also installs Drupal Coder and PHPStan and writes `phpcs.xml.dist` and `phpstan.neon.dist`, so `lando phpcs`, `lando phpcbf`, and `lando phpstan` check your custom modules and themes and skip Drupal CMS's contrib code. See [Lint PHP](https://lando.github.io/v4-preview/guides/recipes/drupal-workflow/#lint-php).

`lando drupal-cms-install` asks before it runs because installing replaces any existing site database; pass `--yes` in a script. It prints the admin username and a generated password when it finishes. Then open the site:

```sh
lando open
lando open --path /user/login
```

`lando open` launches the current app URL in your browser, and `--path` opens a page under it. Add `--print` to print the URL instead. Both pages should render with HTTP 200. On the default Apache stack, check both pages from inside `appserver`, without a browser or the proxy:

```sh
lando exec appserver -- curl --fail --silent --show-error --max-time 30 --output /dev/null --write-out '%{http_code}' http://127.0.0.1/
lando exec appserver -- curl --fail --silent --show-error --max-time 30 --output /dev/null --write-out '%{http_code}' http://127.0.0.1/user/login
```

Each prints `200`. Anything else means Drupal didn't render the page, so check `lando logs -s appserver`.

The generated `drush` and `dr` tasks use the current app URL, including its proxy port, for login links. Set `DRUSH_OPTIONS_URI` or `DRUPAL_URI` to choose another URL. For one command, pass `--uri` to Drush or `--url` to `dr`.

Every flag after `lando drush` goes to Drush, including ones Lando also has: `lando drush status --format=json` passes `--format=json` to Drush. Put Lando's own flags before `drush`, as in `lando --format=json drush status`.

On Windows, a later Composer install can hit Composer's 300-second subprocess
limit while moving Drupal core from `vendor` into `web/` in your project
directory. If Composer reports that `mv` timed out, retry that install
with a bounded timeout for just this command:

```sh
lando exec appserver -- env COMPOSER_PROCESS_TIMEOUT=900 composer install --no-interaction
```

This allows up to 15 minutes for each Composer subprocess. It does not make
writes to the Windows bind mount faster.

## Choose stack options

`--yes` uses PHP 8.5, Apache, MariaDB 11.4, Composer 2, and webroot `web`. Pass `--answer=webroot=docroot` to use `docroot/` instead. A new scaffold needs one directory name. Pass `--answer=testing=true` to set up PHPUnit and Chrome. After init, change an answer under `recipe.options` in `.lando.yml` and run `lando restart`. See [Change recipe options after init](https://lando.github.io/v4-preview/guides/recipes/recipe-options/). To use PHP 8.6, pass `--answer=php=8.6`.

Lando's stock PHP baseline (`10-lando-baseline.ini`) sets a 1G memory limit for Drush and web requests and accepts 100 MB uploads. Set them under `ini:` on `appserver`, for example `lando app:config:set services.appserver.ini.memory_limit 2G`, then run `lando restart`.

To choose a different stack, use this initialization command instead of the
default one above. Run it from the parent directory, not inside the app:

```sh
lando init --recipe drupal-cms --name=my-drupal-cms-app --yes --answer=php=8.6 --answer=webserver=nginx --answer=database=postgres:18 --answer=composer=2
```

Run that optional command from the parent directory, then `cd my-drupal-cms-app` before `lando start`.

To remove containers and networks but keep named data volumes, run `lando destroy --keep-data`. Without `--keep-data`, Lando deletes those volumes, including any databases stored there. See [Keep data across stop, restart, and destroy](https://lando.github.io/v4-preview/guides/tutorial/app-lifecycle/#keep-data-across-stop-restart-and-destroy).

To run project-local Drush cron hourly as `www-data`, pass `--answer=cron=true` at init, or set `recipe.options.cron` to `true` in `.lando.yml` and run `lando restart`. Scheduled cron is off by default. After installing Drupal CMS, `lando schedule:run drupal-cron` runs the job once. Successful hourly runs keep Drupal's last cron timestamp within the default three-hour Automated Cron interval.

For day-to-day tooling and database hosts, see [Run the Drupal CMS recipe](https://lando.github.io/v4-preview/guides/recipes/drupal-cms-workflow/).

## 1. init

```bash
lando init --recipe drupal-cms --name=my-drupal-cms-app --yes
```

## 2. start

```bash
lando start
```

## 3. install-cms

```bash
lando drupal-cms-install --yes
```

## 4. check-drush

```bash
lando drush --version
```

## 5. init

```bash
lando init --recipe drupal-cms --name=my-drupal-cms-nginx --yes --answer=php=8.6 --answer=webserver=nginx --answer=database=postgres:18 --answer=composer=2 --answer=webroot=docroot
```

## 6. inspect

```bash
lando app:config --format=json
```

## Cleanup

```bash
lando destroy -y --volumes
```
