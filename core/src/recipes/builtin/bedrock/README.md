# bedrock

Use this recipe for [Roots Bedrock](https://roots.io/bedrock/), the
Composer-managed WordPress layout, with PHP, MariaDB, and an optional Redis
cache. It writes a Landofile; it does not download Bedrock.

## Host prerequisites

- Lando v4 install with `provider-lando` or `provider-docker`.

## Bootstrapping the codebase

For a new site, run `lando create-project roots/bedrock`, then `lando start`.
In an existing checkout, run `lando start`, then `lando composer install`.
Either way, finish with `lando wp-install`, which passes the URL Lando
publishes.

## Generated services

- `appserver`: `php:8.5` by default, `framework: wordpress`, webroot `web`,
  `uploadDirs: [app/uploads]` so PHP does not run from `web/app/uploads`, and
  `allowOverride: true` so Apache reads the `.htaccess` WordPress writes.
- `database`: `mariadb`.
- `cache`: `redis`, only when prompt `redis` answers `true`. `appserver` then
  loads the phpredis extension.

The PHP prompt accepts `8.3`, `8.4`, `8.5`, and `8.6`, because Bedrock requires
PHP 8.3 or newer.

Lando keeps `WP_ENV`, `DB_NAME`, `DB_USER`, and `DB_HOST` in a fenced block of
`.env`, with an empty `DATABASE_URL` so one set earlier in the file does not
replace them. With `cron` on, the block also sets `DISABLE_WP_CRON`. A value
below the block, or in `.env.local`, wins. `DB_PASSWORD` stays a runtime binding
on `appserver`, next to `WP_HOME`, the URL Lando publishes for that service, and
`WP_SITEURL`, the same URL with `/wp` added.

## Generated tooling

- `lando wp …`: WP-CLI inside `appserver`.
- `lando wp-install …`: `wp core install` with the URL Lando publishes.
- `lando wp-replace-url <old URL>`: Replace an imported site URL with the one Lando publishes.
- `lando composer …`: Composer inside `appserver`.
- `lando create-project <package> [<version>]`: Stage a Composer project outside the app root, promote it into `/app` without overwriting `.lando.yml`, then install `vendor` in place. Add `--no-scripts` to skip the project's hooks.

There is no `wp-config` task: Bedrock commits its own configuration and reads
settings from the environment.
