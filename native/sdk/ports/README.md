# Compare outside plugins with their TypeScript owners

Run the five packages against a Linux x64 native build with the worker
enabled. From `native/`, check the installed packages without an engine:

```sh
python3 -B -m sdk.test.ports dist/lando
```

The check uses new homes and app directories. It tests listener configuration,
routing and storage plans, doctor findings, template scopes and errors, and
notifications for failed lifecycle operations. A broken second observer
must neither erase the first observer's event nor change the refusal.

## Try a package

Use [the SDK guide](../README.md#select-and-approve-the-package-for-one-app)
to install, select and approve each package you want to run. The package
names below go in `x-lando-plugins`. Review the files before granting access.

* **`@outside/mailpit`**: install [mailpit](mailpit). Set the service type
  to `outside-mailpit`. Run `lando plugin:plan --full` and check for
  `smtp` on 1025, `ui` on 8025 and the `/mailpit readyz` check. The
  [resolver](mailpit/index.js) validates wildcard listener addresses and
  rejects port collisions. By default all resolved PHP services send mail
  here. Set `mailFrom: [web]` on the receiver to select just `web`, or
  `mailFrom: false` to select none. Check `lando app:trust --format=json`
  for the receiver and each selected sender. The native planner adds the
  dependency, `LANDO_MAIL_HOST`, `LANDO_MAIL_PORT` and a pinned `msmtp`
  install as root. Exclude senders whose PHP base image can't be verified.
* **`@outside/meilisearch`**: install [meilisearch](meilisearch) and set
  `search` to `type: outside-meilisearch:1`. In `lando plugin:plan --full`,
  look for the HTTP route to `search` on 7700, `/health` probe and writable
  `/meili_data` volume. Changing `port` changes both the probe and route.
  If you set `MEILI_HTTP_ADDR`, grant the resolver access to that key.
  The address must be a wildcard on the same port. The example tests
  planning, not live route publication. The native preview masks the
  default master key `lando` even inside unrelated names and paths.
* **`@outside/lando3`**: install [lando3](lando3). Run
  `lando doctor --section=provider --format=json` and compare
  `@outside/lando3:lando3-shadow` with the built-in `lando3-shadow`.
  Both checks use the same PATH observation. A different executable
  produces `potential-shadow` with manual advice, not a finding about its
  version. Only the built-in sees the paths. Neither runs the candidate.
* **`@outside/notify-lando`**: install [notify](notify). Run
  `LANDO_NOTIFY_THRESHOLD_MS=0 lando start --format=ndjson` in a disposable
  app. Look for `notify.desktop` before the result. The event requests a
  notification. It doesn't prove the desktop displayed one. For restart,
  stop and destroy, use `--renderer=json` and read the notification from
  stderr. Start and rebuild also support that route for single-document
  output. Installation commands don't select app observers.
* **`@outside/template-mustache`**: build the package as shown below.
  [The renderer](mustache/render.js) uses the supplied Landofile context
  for `scope: "landofile"` and only `vars` for other scopes. This is an
  explicit command, not a pre-YAML loader. Don't put secrets in argv.

## Build the Mustache package

From `native/`, create a new directory containing just `plugin.json` and
`index.js`. The publisher checks the vendored Mustache.js 4.2.0 distribution
and MIT license against their SHA-256 pins and includes both in the entry.
No JavaScript package manager runs during installation.

```sh
out=$(mktemp -d)
sh sdk/ports/mustache/bundle.sh "$out/mustache"
dist/lando plugin:test "$out/mustache" --command=mustache:render -- \
  '--context={"scope":"recipe","vars":{"label":"A&B"}}' 'service {{label}}'
```

Check that `result` contains `service A&B`, without HTML escaping.
Install `$out/mustache`, not the source directory. To change the renderer,
edit `render.js` and build into a new directory.

## Compare plans and delivery

Use a bootstrapped checkout and an isolated managed engine with an `apps`
directory. Run only under the disposable engine wrapper. The test grants
the local packages access in that home, starts and stops two apps and
leaves the plans and event streams there for inspection. It needs Bun for
the TypeScript oracles and `curl` for loopback SMTP and HTTP.

```sh
umask 022
engine="$HOME/.local/opt/bl/e/sdk"
ref="$HOME/projects/core4-worktrees/ts-oracle-main/core/dist/lando"
sh "$HOME/.local/opt/bl/tools/bl-env.sh" "$engine" python3 -B -m sdk.test.compare_ports \
  dist/lando "$ref" "$(command -v bun)"
```

The [comparison](../test/compare_ports.py) prints each difference. Only
the app and service `resolvedAt` timestamps can vary for the command and
observer. Bundled IDs are reserved, so the independent service also changes
`type`, `serviceTypeId`, `LANDO_SERVICE_TYPE`, the launcher service type
and one feature ID. Any other plan difference fails the check.

The test compares the rendered subject with the TypeScript engine, checks
the notification for both a refused and a successful start, then sends
mail and checks the exact subject, recipient and body through the HTTP API.
It disables routing on the reference and uses a native installation without
a running router. The native preview warns about unpublished routes.
This tests published loopback ports, not proxy URLs or TLS. Power off your
disposable engine when you're finished.
