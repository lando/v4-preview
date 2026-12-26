# Jekyll

Create the Lando services for Jekyll, with a Ruby builder and nginx for
generated static files. The recipe writes `.lando.yml`, not a Jekyll site.
Install the gems and create the site with `lando bundle` and `lando jekyll`,
then start the app.

Before you begin, install Lando and complete provider setup. For a new app,
run the initialization command from the directory that will contain it. If this
README is already in a generated app, skip the `lando init` and `cd` lines below. Run
the remaining app commands from that directory.

```sh
lando init --recipe jekyll --name=my-jekyll --yes
cd my-jekyll
```

Jekyll declares no recipe options, so the only prompt is the app name and `--yes` answers it. Pass an undeclared `--answer` and init fails instead of quietly ignoring it.

The scaffold writes only `.lando.yml`. Its `builder` service runs `bundle exec jekyll serve --host 0.0.0.0 --port {{ service.port }}`, which needs a Gemfile and installed gems, and carries a build step that installs `build-essential`, `libssl-dev`, and `zlib1g-dev` so native gems compile without extra apt setup. You can run `lando bundle` and `lando jekyll` before the first start: when `builder` isn't running, they start it [parked](https://lando.github.io/v4-preview/guides/services/park-a-service/), with the container up but the Jekyll server not running. After the gems and site are in place, `lando start` runs the server. To move the development server, change `port:` on `builder` (default `4000`). Open the **builder** URL from `lando info` while the server runs. The app hostname URL (`web`) serves `_site/` over HTTPS through nginx once a build has written it; HTTP requests redirect to HTTPS (set `scheme: both` on the route to serve plain HTTP too).

For install, scaffold, build, browse, and cleanup steps, see [Run the Jekyll recipe](https://lando.github.io/v4-preview/guides/recipes/jekyll-workflow/).

To remove the app containers and networks, use `--keep-data` to keep the
named data volumes. Otherwise Lando deletes them. See [Keep data across stop, restart, and destroy](https://lando.github.io/v4-preview/guides/tutorial/app-lifecycle/#keep-data-across-stop-restart-and-destroy):

```sh
lando destroy --keep-data
```
