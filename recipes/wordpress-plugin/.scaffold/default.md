# Start a WordPress plugin app

Run a local WordPress site around your plugin or theme checkout. Init writes a
Landofile into that checkout, and the first start installs WordPress into the
`/app` volume.

You need Lando installed, provider setup complete, and the router enabled:
this recipe cannot plan with the router disabled because it needs the published
site URL (`services.appserver.url` with Apache or `services.edge.url` with
nginx). Run init from the plugin or theme root so `.lando.yml` lands next to
the plugin PHP file or `style.css`:

```sh
lando init . --recipe wordpress-plugin --name=example --yes --answer=slug=example
lando start
lando info
```

`--yes` keeps WordPress `latest`, PHP 8.4, Apache, MariaDB 11.4, Composer 2,
type `plugin`, and slug `example`. The site's webroot is always `/app`. Change
the slug with `--answer=slug=my-plugin` so it matches the directory WordPress
should load. Use `--answer=type=theme` for a theme checkout. Lando does not
detect the slug at init.

The first `lando start` downloads WordPress around your plugin, which takes a
few minutes. `lando info` shows the app URL. The site lives in a named volume
at `/app`, and your plugin is mounted at `/app/wp-content/plugins/<slug>` (or
`themes` for a theme). WordPress core and its bundled default themes stay in
that volume, so plugin sites render right away while your repository holds only
the plugin or theme. Bundled plugins are skipped, and a theme checkout that
shares a bundled theme's slug is never overwritten.

The host IDE can index your checkout (including any of its own Composer
dependencies), but not WordPress core in the volume. For extension
breakpoints, map the local checkout to its nested container path rather than
`/app` in the IDE's server settings.
Lando does not create a separate host copy of WordPress core for indexing.

The first sync configures `WP_DEBUG` and `WP_DEBUG_LOG` (writing PHP notices to
`/app/wp-content/debug.log` with `WP_DEBUG_DISPLAY` off so HTML and `/wp-json/`
responses stay clean), binds `WP_HOME` and `WP_SITEURL` to `LANDO_SITE_URL`,
sets `/%postname%/` permalinks with standard `.htaccess` rewrite rules if no
`.htaccess` exists, and prints the admin login URL, username `admin`, email
`admin@<hostname>`, generated password, and debug log path. That password is
stored before `wp core install`, so a kill before or after install retries with
that password and does not reset the admin account. That password is shown only
in the `lando wordpress-plugin-sync` output for an install or reinstall. Reset
it later with `lando wp user update admin --user_pass=NEWPASSWORD`. After that,
the password stored in the sync record is stale, and a reinstall restores the
stored one.

Run your plugin or theme's own PHPUnit tests from the checkout root so
`phpunit.xml.dist` applies (this recipe does not bundle the WordPress core
PHPUnit test library):

```sh
lando phpunit
lando wp plugin list
```

Every `lando start` brings the site in line with `recipe.options.wordpress`,
the published URL, and `composer.json`. Run `lando wordpress-plugin-sync` to
apply `recipe.options.wordpress` or `composer.json` edits without restarting;
URL and database changes apply on the next `lando start` or `lando restart`.
When database credentials or the database type/version
(`recipe.options.database`, such as `mariadb:11.4` or `mysql:8.0`) change, sync
rewrites `wp-config.php` and installs WordPress if the target database is empty. The
plugin's `composer.json` is installed in place and never edited. With no
`composer.lock`, that install writes `composer.lock` and `vendor/` into the
checkout. Sync installs those dependencies before it activates the plugin, so a
fresh checkout with no `vendor/` can `require` `vendor/autoload.php`.

## Choose stack options

Pass `--answer` for nginx plus FPM, another PHP, another database, or another
WordPress version. PHP 8.6 is a valid `--answer=php=8.6`.

```sh
lando init . --recipe wordpress-plugin --name=example --yes \
  --answer=slug=hello \
  --answer=type=theme \
  --answer=php=8.5 \
  --answer=webserver=nginx \
  --answer=database=mysql:8.0 \
  --answer=wordpress=6.6.2
```

`lando destroy -y` removes the app containers and networks and keeps its named
volumes, including the WordPress site at `/app`.

## 1. scaffold

```bash
lando init --recipe wordpress-plugin --name=example --yes --answer=slug=example
```

## 2. inspect

```bash
lando app:config --format=json
```

## 3. init

```bash
lando init --recipe wordpress-plugin --name=example-theme --yes --answer=slug=hello --answer=type=theme --answer=php=8.5 --answer=webserver=nginx --answer=database=mysql:8.0 --answer=wordpress=6.6.2
```

## 4. inspect

```bash
lando app:config --format=json
```

## Next

* [Develop a WordPress plugin or theme](../../../docs/guides/recipes/wordpress-plugin-workflow.mdx)

## Cleanup

```bash
lando destroy -y
```
