# Develop a Ghost theme

Edit a Ghost theme on your host and reload a local Ghost 6 site to see the
change. The recipe runs the official `ghost:6-alpine` image with SQLite, mounts
your theme into it, and gives the app its own mail inbox.

You need Lando 4 with a ready provider (run
[`lando setup`](https://lando.github.io/v4-preview/guides/setup/provider-auto-setup/) once) and the
router on, which is the default. The app uses two images, Ghost and the inbox.
Lando pulls any that your machine doesn't have yet when you first start it.

Pick one way to begin, then continue at
[Open the site and the inbox](#open-the-site-and-the-inbox):

* You have a theme: [start from your theme](#start-from-your-theme).
* You want a new one: [start a new theme](#start-a-new-theme).

## Start from your theme

Run this from the root of your theme, the directory that holds `package.json`:

```sh
lando init . --recipe ghost-theme --yes
```

Init writes `.lando.yml` and leaves your theme files alone. The app takes the
directory's name. Pass `--name=<name>` to choose another.

If the directory already has a `.lando.yml`, init stops and changes nothing.
When that file came from this recipe, skip init and go to
[Open the site and the inbox](#open-the-site-and-the-inbox).

Ghost reads the theme files as they are on your host. If your theme has its
own build step, keep running it the way the theme's README says.

## Start a new theme

Run this from the directory where you want the theme's folder:

```sh
lando create ghost-theme ghost-starter --yes
cd ghost-starter
```

Lando writes a starter theme and its `.lando.yml` into `ghost-starter`. You
don't need Node or npm on your host to use it. See
[Create a Ghost theme](https://lando.github.io/v4-preview/templates/ghost-theme/) for the files it
contains.

## Open the site and the inbox

From the theme directory on your host, start the app and list its URLs:

```sh
lando start
lando info
```

`lando info` shows an HTTPS URL for `ghost`, the site, and one for `inbox`.
Either may include a [fallback port](https://lando.github.io/v4-preview/guides/subsystems/proxy-traefik/#fallback-ports)
such as `:8443`. Open the `ghost` URL to see the site with Ghost's default
theme.

Ghost's SMTP settings point at `inbox`, a [Mailpit service](https://lando.github.io/v4-preview/guides/services/mailpit/)
that belongs to this app. To read mail Ghost sends, open the `inbox` URL from
`lando info`, not the machine-wide Mailpit.

## Activate the theme

Ghost doesn't switch to your theme by itself. Do this once per site:

1. Open the `ghost` URL with `/ghost/` added and create the owner account.
2. Open **Settings**. Under **Site**, select **Theme**, then **Change theme**.
3. Select **Installed**, find your theme, and select **Activate**.

Look for the `name` from your theme's `package.json`. Ghost shows the mount
folder in parentheses, so the starter appears as `ghost-starter (local-theme)`.

Reload the `ghost` URL. The page now comes from your templates.

If Ghost asks for a verification code when you sign in again, open the `inbox`
URL from `lando info`, open the newest message, and enter the code from it.

## Edit the theme

Change a template on your host and reload the page. In a starter theme, open
`index.hbs`, change `Latest posts` to `Field notes`, and reload the home page
to see the new heading. Ghost runs in development mode, so edits to existing
templates and partials show up without a restart.

Restart after you add a template file such as `post-coming-soon.hbs`, create
the first partial in a new `partials/` folder, or change locale files or the
theme's `config` in `package.json`:

```sh
lando restart
```

## Check the theme with gscan

[gscan](https://gscan.ghost.org/) is Ghost's theme checker. The Ghost image
already includes it, so there's nothing to install:

```sh
lando gscan
```

The command checks the theme root against Ghost 6. Run it from the theme
directory or any folder under it.

The command exits nonzero when gscan reports an error, such as a theme
without `post.hbs`. Fix errors first. With warnings only, it exits 0. A new
starter theme has no errors.

## Stop, rebuild, or destroy

The site's content lives in a named volume: the SQLite database, your owner
account, the active theme setting, and uploads. `lando stop`, `lando restart`,
and `lando rebuild` keep it.

To remove the containers and keep that volume, run:

```sh
lando destroy --keep-data --yes
```

`lando start` then brings the same site back.

Without `--keep-data`, `lando destroy` deletes the volume too. The next start
is a new site with no owner account, and you activate the theme again. Your
theme files on the host stay either way. See
[Keep data across stop, restart, and destroy](https://lando.github.io/v4-preview/guides/tutorial/app-lifecycle/#keep-data-across-stop-restart-and-destroy).

## Next

* [Who owns your app files](https://lando.github.io/v4-preview/guides/services/file-ownership/)
* [Add a Compose service](https://lando.github.io/v4-preview/guides/services/compose-passthrough/)
