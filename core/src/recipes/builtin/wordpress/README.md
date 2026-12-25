# wordpress

Use this recipe for WordPress with PHP, MariaDB, and an optional Redis cache.
It writes a Landofile but does not download WordPress. Add WordPress through
the generated tooling or place the application files in the app yourself.

## Host prerequisites

- Lando v4 install with `provider-lando` or `provider-docker`.

## Generated services

- `appserver`: `php:8.5` by default (prompt: `php`), `framework: wordpress`,
  `allowOverride: true` so Apache reads the `.htaccess` WordPress writes,
  with mysqli and pinned, checksum-verified WP-CLI on stock images,
  with the 512M memory limit and 100 MB upload limit from Lando's stock PHP
  baseline (`conf.d/10-lando-baseline.ini`); set `ini:` on `appserver` to change them.
- `database`: `mariadb`.
- `cache`: `redis`, only when prompt `redis` answers `true`. `appserver` then
  loads the phpredis extension.

Open the HTTPS URL from `lando info`. The proxy redirects HTTP requests to
the same path and query on the published HTTPS port.

## Generated tooling

- `lando wp …`: WP-CLI inside `appserver`, with root tooling enabled.
- `lando wp-config …`: Create `wp-config.php` with the app's database settings and the URL Lando publishes. It reads `DISABLE_WP_CRON` from the environment, so changing `recipe.options.cron` and restarting switches between scheduled and page-load cron. Pass `--force` to replace an existing file.
- `lando wp-install …`: `wp core install` with the URL Lando publishes.
- `lando wp-replace-url <old URL>`: Replace an imported site URL with the one Lando publishes.
- `lando composer …`: Composer inside `appserver`.
- `lando create-project <package> [<version>]`: Stage a Composer project outside the app root, promote it into `/app` without overwriting `.lando.yml`, then install `vendor` in place. Add `--no-scripts` to skip the project's hooks.

## Limitations

- No WordPress source bootstrap. The recipe writes a Landofile only and does
  not fetch WordPress or run a package install after init. Install WordPress
  with `lando wp core download`, `lando wp-config`, and `lando wp-install` after
  `lando start`, or add the files yourself. For Bedrock, use the `bedrock` recipe.
- The recipe does not configure WordPress multisite or install WP-CLI plugins for you. To run a subdomain network, follow the [WordPress multisite guide](../../../../../docs/guides/recipes/wordpress-multisite.mdx).
