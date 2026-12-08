# wordpress

Use this recipe for WordPress with PHP, MariaDB, and an optional Redis cache.
It writes a Landofile but does not download WordPress. Add WordPress through
the generated tooling or place the application files in the app yourself.

## Host prerequisites

- Lando v4 install with `provider-lando` or `provider-docker`.

## Generated services

- `appserver`: `php:8.4` by default (prompt: `php`), `framework: wordpress`,
  with mysqli and pinned, checksum-verified WP-CLI on stock images,
  with the 512M memory limit and 100 MB upload limit from Lando's stock PHP
  baseline (`conf.d/10-lando-baseline.ini`); a later drop-in such as `zz-custom.ini` changes them.
- `database`: `mariadb`.
- `cache`: `redis` (only when prompt `redis` answers `true`).

## Generated tooling

- `lando wp …`: WP-CLI inside `appserver`, with root tooling enabled.
- `lando composer …`: Composer inside `appserver`.

## Limitations

- No WordPress source bootstrap. The recipe writes a Landofile only and does
  not fetch WordPress or run a package install after init. Install WordPress
  with `lando wp core download` after `lando start`, or add the files yourself.
- The recipe does not configure WordPress multisite or install WP-CLI plugins for you; to run a subdomain network, follow the [WordPress multisite guide](../../../../../docs/guides/recipes/wordpress-multisite.mdx). Its default route supports HTTP and HTTPS through Lando's proxy; complete local CA trust setup for browser-trusted HTTPS.
