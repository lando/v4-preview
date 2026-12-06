# wordpress-plugin

Use this recipe when the git repository is a WordPress plugin or theme. Initialization
writes a Landofile into that repository. The first `lando start` builds a WordPress
site in a `site` volume at `/app` around the checkout, which Lando mounts at
`/app/wp-content/plugins/<slug>`, or `/app/wp-content/themes/<slug>` when
`recipe.options.type` is `theme`.

## Host prerequisites

- Lando v4 with provider setup complete and the router enabled; this recipe
  cannot plan with the router disabled because it needs the published site URL
  (`services.appserver.url` with Apache or `services.edge.url` with nginx).
- Run `lando init` from the plugin or theme root. Set `slug` to the directory
  name WordPress should load. Lando does not detect the slug at init.

## The WordPress site

The Landofile's `post-start` event runs the `wordpress-plugin-sync` task, so the
first start downloads WordPress and every later start, restart, and rebuild
updates the site only when its inputs changed. WordPress core and its bundled
default themes live in the volume (bundled plugins are skipped, and a theme
checkout that shares a bundled theme's slug is never overwritten).
The checkout's `composer.json` is installed in place and is never edited. With
no `composer.lock`, that install writes `composer.lock` and `vendor/` into the
checkout. Sync installs those dependencies before it activates the plugin, so a
fresh checkout with no `vendor/` can `require` `vendor/autoload.php`.

Run `lando wordpress-plugin-sync` to apply an edit to `recipe.options.wordpress`
or `composer.json` without restarting; URL and database changes apply on the
next `lando start` or `lando restart`. It reports that the site is up to date
when nothing changed. It re-downloads WordPress only when the version constraint
changes, rewrites `wp-config.php` when database credentials or the database
type/version (`recipe.options.database`, such as `mariadb:11.4` or `mysql:8.0`)
change, and installs WordPress if the target database is empty. A URL change alone updates `siteurl` and `home`.

If the sync reports a missing mount or header, set `recipe.options.slug` and
`recipe.options.type` in `.lando.yml` to match the checkout, run `lando restart`,
then rerun `lando wordpress-plugin-sync`.

## First-run admin and debug defaults

The first successful sync writes `wp-config.php` with `WP_DEBUG` and
`WP_DEBUG_LOG` enabled (`WP_DEBUG_DISPLAY` false, logging to
`/app/wp-content/debug.log`) and dynamic `WP_HOME`/`WP_SITEURL` from
`LANDO_SITE_URL`, configures `/%postname%/` permalinks and standard `.htaccess`
rewrite rules when absent, installs WordPress, and creates this admin user:

- Admin URL: `<site URL>/wp-admin/`
- Username: `admin`
- Email: `admin@<hostname>` from the app's published URL
- Password: generated once, stored in the site volume sync record before
  `wp core install`, so a kill before or after install retries with that
  password and does not reset the admin account

That password, the admin URL, and the debug log path are printed only in the
`lando wordpress-plugin-sync` output for an install or reinstall, including the
`post-start` run on the first `lando start`. Later up-to-date syncs do not
reprint it. If you lose it, set a new one with
`lando wp user update admin --user_pass=NEWPASSWORD`. After that, the password
stored in the sync record is stale, and a reinstall restores the stored one.

## Generated services

- `appserver`: `php:8.4` by default, `framework: wordpress` (stock pinned WP-CLI),
  webroot `/app`, the `site` volume at `/app`, and the checkout mounted under it.
- `database`: MariaDB 11.4 by default, with a MySQL option.
- `edge` (nginx answers only): serves the same `site` volume, read-only.

The PHP prompt accepts `8.1`, `8.2`, `8.3`, `8.4`, `8.5`, and `8.6`. These
are accepted recipe inputs, not a guarantee that every WordPress or plugin
version supports every PHP version. Choose a version supported by your project.

## Generated tooling

- `lando wp …`: WP-CLI from `/app`.
- `lando composer …`: Composer from your current directory so the plugin's
  `composer.json` applies.
- `lando wordpress-plugin-sync`: Build or update the site to match `.lando.yml`.
- `lando phpunit …`: Run your plugin or theme's own PHPUnit tests through
  `:php-local`, from your current directory so `phpunit.xml.dist` applies (does
  not bundle the WordPress core PHPUnit test library).
