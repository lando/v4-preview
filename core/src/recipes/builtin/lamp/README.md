# lamp

Use this recipe for a PHP app served by Apache with a MariaDB database. The
LAMP stack (Linux, Apache, MariaDB, and PHP) does not select an application
framework for you.

## Host prerequisites

- Lando v4 install with `provider-lando` or `provider-docker`.

## Generated services

- `appserver`: `php:8.5` by default, with the Apache-based PHP image.
- `database` defaults to `mariadb:11.4`. Choose MariaDB (10.11, 11.4, 11.8) or MySQL (8.0, 8.4, 9.7).

The PHP prompt accepts `8.1`, `8.2`, `8.3`, `8.4`, `8.5`, and `8.6`. These
are accepted recipe inputs, not a guarantee that every application or framework
version supports every PHP version. Choose a version supported by your project.

## Generated tooling

- `lando composer …`: Composer.
- `lando create-project <package> [<version>]`: Stage a Composer project outside the app root, promote it into `/app` without overwriting `.lando.yml`, then install `vendor` in place. Add `--no-scripts` to skip the project's Composer hooks.
- `lando php …`: PHP CLI inside the appserver service.

The container helper mounts `lando-create-project` on the service PATH, so this recipe declares the task rather than the program; disabling Composer removes the tool entry.

## Limitations

- This recipe selects the Apache PHP variant. The PHP service also supports FPM and CLI variants; configure your Landofile explicitly if you need a different service layout.
- Lando enables `mod_rewrite` during the stock Apache service build and
  generates the vhost itself. The PHP service exposes `webroot:` and
  `allowOverride:` for that vhost; there is no vhost template option. Supply
  your own `command:` or `entrypoint:` if you need a custom Apache startup.
