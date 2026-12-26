# Start a Drupal contrib app

Run a local Drupal site around your module, theme, or profile checkout. The
extension root must have exactly one `*.info.yml`. Init writes a Landofile into
that checkout, and the scaffold installs Drupal into the `/app` volume.

You need Lando installed and provider setup complete. Run init from the
extension root so `.lando.yml` lands next to the info file:

```sh
lando init . --recipe drupal-contrib --name=example --yes --answer=project=example
lando start
lando info
```

`--yes` keeps Drupal 11, PHP 8.4, Apache, MariaDB 11.4, Composer 2, type
`module`, and machine name `example`. The site's webroot is always `/app/web`.
Change the machine name with `--answer=project=my_module` so it matches
`my_module.info.yml`. Use `--answer=type=theme` or `--answer=type=profile` when
the info file says so.

The first `lando start` builds the Drupal site around your extension, which
takes a few minutes while Composer downloads Drupal. `lando info` shows the app's
HTTPS URL. HTTP requests redirect to HTTPS; set `scheme: both` on the route to
serve plain HTTP too. The site lives in a named volume at `/app`, and your extension is mounted
at `/app/web/modules/custom/<project>` (or `themes` / `profiles`). Drupal core
and `vendor/` stay in that volume, so your repository holds only your extension.
Host IDEs do not index those volume-only files from the checkout alone.
For extension breakpoints, map the local checkout to its nested container
path in the IDE's server settings, not `/app`. Lando does not create a separate
host copy for indexing.

Run tests from the extension root. Paths are relative to where you run them:

```sh
lando drush status
lando phpunit tests/src/Unit
```

`lando phpcs`, `lando phpcbf`, and `lando phpstan` read your extension's
`phpcs.xml.dist` and `phpstan.neon.dist`. Without them, `lando phpcs` checks the
extension against Drupal and DrupalPractice, and a bare `lando phpstan` analyses
it at level 0. See [Lint PHP](https://lando.github.io/v4-preview/guides/recipes/drupal-contrib-workflow/#lint-php).

The site requires your extension's `require` and `require-dev` entries but
never installs the extension as a Composer package. Every `lando start` brings
the site in line with your extension's `composer.json` and
`recipe.options.drupal` in `.lando.yml`; run `lando drupal-contrib-sync` to do it
without restarting.

## Choose stack options

Pass `--answer` for nginx plus FPM, another PHP, another database, or another
Drupal version. PHP 8.6 is a valid `--answer=php=8.6`. After init, change an
answer under `recipe.options` in `.lando.yml` and run `lando restart`. See
[Change recipe options after init](https://lando.github.io/v4-preview/guides/recipes/recipe-options/).

The Drupal version is a major such as `11` or `12`, or a major and minor such
as `11.4` to stay on one minor release. In `.lando.yml`, quote the version,
for example `drupal: "12"`.

Drupal 12 needs PHP 8.5 or newer (init selects PHP 8.5 automatically when you
pass `--answer=drupal=12`). With PostgreSQL it needs version 18 or newer, so
it rejects the `postgres:16` and `postgres:17` choices. Init rejects incompatible
PHP or PostgreSQL answers before writing `.lando.yml`. `lando phpunit` doesn't
run on Drupal 12 yet. Follow [issue #3596](https://github.com/lando/v4-preview/issues/3596).

This example keeps Drupal 11 on its 11.4 minor:

```sh
lando init . --recipe drupal-contrib --name=example --yes \
  --answer=project=example \
  --answer=type=module \
  --answer=php=8.5 \
  --answer=webserver=nginx \
  --answer=database=postgres:18 \
  --answer=drupal=11.4
```

`lando destroy --keep-data` removes containers and networks but keeps named data
volumes, including the Drupal site at `/app`. See [Keep data across stop,
restart, and destroy](https://lando.github.io/v4-preview/guides/tutorial/app-lifecycle/#keep-data-across-stop-restart-and-destroy).

For dependency changes, switching Drupal core, and fixing a failed sync, see
[Run the Drupal contrib recipe](https://lando.github.io/v4-preview/guides/recipes/drupal-contrib-workflow/).

## 1. scaffold

```bash
lando init --recipe drupal-contrib --name=example --yes --answer=project=example
```

## 2. inspect

```bash
lando app:config --format=json
```

## 3. init

```bash
lando init --recipe drupal-contrib --name=example-theme --yes --answer=project=hello --answer=type=theme --answer=php=8.5 --answer=webserver=nginx --answer=database=postgres:18 --answer=drupal=11.4
```

## 4. inspect

```bash
lando app:config --format=json
```

## Cleanup

```bash
lando destroy -y
```
