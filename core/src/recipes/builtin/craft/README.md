# craft

Use this recipe for Craft CMS 5 with Apache PHP and MariaDB or MySQL. It
extends the `lamp` recipe, points Apache at `web/`, and adds Craft CLI
tooling inside `appserver`. The recipe writes a Landofile and a PHP memory
limit file; it does not download Craft.

## Host prerequisites

- Lando v4 install with `provider-lando` or `provider-docker`.

## Bootstrapping the codebase

The recipe writes a Landofile. Lando's stock PHP baseline gives the Craft CLI
and web requests a 512M memory limit; set `ini:` on `appserver` to change it. After `lando start`, run `lando create-project craftcms/craft "^5"`
from a terminal. It installs the starter in the app root and runs its Composer
hooks, which swap in the project's `composer.json`, generate Craft's keys, and
start Craft's installer. The installer asks for the admin account and site
name and offers the URL Lando publishes as the site URL.

Craft's installer needs a terminal. In a script, pass `--no-scripts` to
`lando create-project` and install with `lando craft-install`, which takes
every answer as an option. `--no-scripts` leaves the starter's
`composer.json.default` beside `composer.json`; the two differ only in the
scripts Composer runs when it creates a project.

## Generated services

- `appserver` - `php:8.4` by default, with the Apache-based PHP image,
  `framework: craft`, and webroot `web`.
- `database` - `mariadb`.

The PHP prompt accepts `8.2`, `8.3`, `8.4`, `8.5`, and `8.6`. These
are accepted recipe inputs, not a guarantee that every Craft version
supports every PHP version. Choose a version supported by your project.

Lando keeps Craft's database host, port, database, and user in a fenced
block of `.env`, plus development defaults (`CRAFT_DEV_MODE`,
`CRAFT_ENVIRONMENT`, `CRAFT_ALLOW_ADMIN_CHANGES`, `CRAFT_DISALLOW_ROBOTS`).
`CRAFT_DB_PASSWORD` stays a runtime binding on `appserver`.
`PRIMARY_SITE_URL` is the URL Lando publishes for that service.

## Generated tooling

- `lando craft …` - the Craft CLI inside the appserver service, through `:php-local`, from any directory in the app.
- `lando craft-install …` - `craft install --site-url=<site URL> --interactive=0` inside the appserver service, so it never prompts. Pass email, username, password, and site name.
- `lando composer …` - Composer.
- `lando create-project <package> [<version>]` - Stage a Composer project outside the app root, promote it into `/app` without overwriting `.lando.yml`, install `vendor` in place, and run the project's Composer hooks (inherited from `lamp`). Add `--no-scripts` to skip those hooks.
- `lando php …` - PHP CLI inside the appserver service.
