# Start a WordPress plugin app

Use this recipe when your repository is a WordPress plugin or theme, not a
whole site. Lando builds a WordPress site in a volume at `/app` and mounts your
checkout into it at `/app/wp-content/plugins/<slug>`, or
`/app/wp-content/themes/<slug>` for a theme.

Start with Lando installed, provider setup complete, and the router enabled.
The recipe needs the site's published URL.

## Init and start

Lando doesn't detect the slug or the type, so pick them before you init:

* `slug` is the directory name WordPress should load. Replace `example` in the
  command below.
* The type is `plugin` unless you add `--answer=type=theme`. A plugin needs a
  root PHP file with a `Plugin Name:` header. A theme needs a root `style.css`
  with a `Theme Name:` header.

Run these from the plugin or theme root on your host:

```sh
lando init . --recipe wordpress-plugin --name=example --yes --answer=slug=example
lando start
lando info
```

`--yes` keeps WordPress `latest`, PHP 8.4, Apache, MariaDB 11.4, and
Composer 2. The first `lando start` downloads WordPress and its bundled themes
into the volume, skipping bundled plugins. It installs your checkout's Composer
dependencies before activation. This can take a few minutes. `lando info` shows
the HTTPS site URL. The router redirects HTTP requests to the same path and
query on the published HTTPS port.

Check that WordPress activated the checkout:

```sh
lando wp plugin list
```

Your slug shows with status `active`. For a theme, run `lando wp theme list`
instead.

## Log in to the admin

The first start prints the admin URL (`<site URL>/wp-admin/`), the username
`admin`, and a generated password. Lando prints that password only when it
installs WordPress, so copy it then.

If you lose it, set a new one with
`lando wp user update admin --user_pass=NEWPASSWORD`. The generated password
stays stored in the site volume. If Lando installs WordPress again on that same
volume, for example into an empty database, the admin gets the generated
password back, not the one you set.

## What you get

| Service | What it runs |
| --- | --- |
| `appserver` | PHP with WP-CLI and Composer. Serves `/app` with Apache, or runs PHP-FPM when you choose nginx. |
| `database` | MariaDB 11.4, or MySQL 8.0. |
| `edge` | nginx, only when you choose it. Serves the same site volume read-only. |

| Command | What it does |
| --- | --- |
| `lando wp` | WP-CLI for the site in `/app`. |
| `lando composer` | Composer from your current directory, so your checkout's `composer.json` applies. |
| `lando phpunit` | The PHPUnit in your checkout's `vendor/bin`, from your current directory. |
| `lando wordpress-plugin-sync` | Applies changes to Composer files or `recipe.options.wordpress` without restarting. |

## Choose stack options

To pick nginx plus FPM, another PHP, another database, or another WordPress
version, pass more `--answer` flags to the init command. Run this instead of
the first init command, not after it. In an app you already initialized, change
the answer under `recipe.options` in `.lando.yml` and run `lando restart`. See
[Change recipe options after init](https://lando.github.io/v4-preview/guides/recipes/recipe-options/).

Choose a MariaDB (10.11, 11.4, 11.8) or MySQL (8.0, 8.4, 9.7) version
that matches your app. For example, use `--answer=database=mysql:8.4`.

```sh
lando init . --recipe wordpress-plugin --name=example --yes \
  --answer=slug=hello \
  --answer=type=theme \
  --answer=php=8.5 \
  --answer=webserver=nginx \
  --answer=database=mysql:8.0 \
  --answer=wordpress=6.6.2
```

The recipe accepts PHP `8.1` through `8.6`. Choose a version that both
WordPress and your plugin or theme support.

## Next

[Develop a WordPress plugin or theme](https://lando.github.io/v4-preview/guides/recipes/wordpress-plugin-workflow/)
picks up from here: [edit code and reload](https://lando.github.io/v4-preview/guides/recipes/wordpress-plugin-workflow/#edit-code-and-reload),
[run your PHPUnit tests](https://lando.github.io/v4-preview/guides/recipes/wordpress-plugin-workflow/#run-the-phpunit-tests),
and [apply Composer, WordPress version, slug, or database changes](https://lando.github.io/v4-preview/guides/recipes/wordpress-plugin-workflow/#apply-a-change).

`lando destroy --keep-data` removes containers and networks but keeps named data
volumes, including the WordPress site at `/app`.
