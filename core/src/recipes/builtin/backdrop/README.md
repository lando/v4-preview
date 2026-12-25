# backdrop

Use this recipe for Backdrop CMS with Apache PHP and MariaDB. It extends the
`lamp` recipe and adds Bee tooling inside `appserver`. The recipe configures the
services but does not download Backdrop.

## Host prerequisites

- Lando v4 install with `provider-lando` or `provider-docker`.

## Bootstrapping the codebase

The recipe writes a Landofile only. The prompts come from the `lamp` recipe. After
`lando start`, install Backdrop into the app root if it is empty.

## Generated services

- `appserver` - `php:8.5` by default, with the Apache-based PHP image and
  `BACKDROP_SETTINGS` for the database. The `BACKDROP_SETTINGS` value
  names `{{ services.database.creds.database }}` as the database, so it follows the
  folder's data name across renames, and is visible to both Bee and Apache.
- `database` - `mariadb`.

## Generated tooling

- `lando bee …` - Bee inside the appserver service.
- `lando composer …` - Composer.
- `lando create-project <package> [<version>]` - Stage a Composer project outside the app root, promote it into `/app` without overwriting `.lando.yml`, then install `vendor` in place (inherited from `lamp`). Add `--no-scripts` to skip the project's Composer hooks.
- `lando php …` - PHP CLI inside the appserver service.
