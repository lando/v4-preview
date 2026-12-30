# Write a native Lando plugin

Start with [your first command](FIRST-COMMAND.md) to create, test, build and
link a package from an empty directory. Use [the template](template) to add
a service type or a command. A data-only
plugin needs just `plugin.json`. Commands and computed defaults also need
one self-contained `index.js` expression. Lando doesn't install dependencies,
import modules or run package scripts. Use the Linux x64 build with the
worker enabled for these examples.

## Target API 3

The native manifest and worker protocol are frozen together at `api: 3`.
Check `lando plugin:schema` on the oldest host you support. Its
`properties.api.const` must be `3`; check `properties` for optional
contributions you use, too. Your package's `version` is a release number,
not a range of Lando versions. Lando checks the manifest before running
your code. There's no handshake, version guessing or automatic downgrade.

An API 3 host must keep accepting earlier API 3 releases, including the
[archived garden package](test/garden-1.0.0.tgz). That doesn't grant them
trust. The same capture, review, activation, effect and service checks
apply to old and new releases. New fields must be optional for existing
packages. Ignore unfamiliar input fields in your worker. Don't send extra
reply or manifest fields: older hosts reject them. Changing a field's
meaning, making a new field required or changing the reply format requires
a new API revision.

The supported window is API 3 only. A native manifest for API 1, 2 or a
future revision fails with `PluginUnsupportedApiError`. An update refused
at this point leaves the installed copy in place. A TypeScript package
with just `package.json` isn't a native release. Port it rather than
changing the version number.

## Port a TypeScript plugin

Native Lando doesn't load `package.json` entry points. Start with
[a native command](FIRST-COMMAND.md) and move declarations into `plugin.json`.
Keep static service settings there. Bundle any pure JavaScript as one `index.js`
expression, without imports, and declare host requests instead of calling host
APIs. Compare [the outside ports](ports/README.md) with your plugin and check
[the worker contract](CONTRACT.md) before packaging. Test without grants first.

## Try a command without installing it

Run these commands from `native/` in Bash with a disposable home.
The example uses an isolated app so it won't pick up your project settings.

```sh
bin="$PWD/dist/lando"
sdk="$PWD/sdk"
demo=$(mktemp -d)
mkdir "$demo/home" "$demo/app"
cp "$sdk/example/.lando.yml" "$demo/app/"
cd "$demo/app"
lando() {
  env -i HOME="$demo/home" PATH=/usr/bin:/bin LANDO_TELEMETRY=0 \
    LANDO_SYSTEM_PLUGIN_ROOT="$demo/system" LANDO_USER_DATA_ROOT="$demo/data" \
    LANDO_USER_CONF_ROOT="$demo/conf" LANDO_USER_CACHE_ROOT="$demo/cache" "$bin" "$@"
}
lando plugin:schema
lando plugin:test "$sdk/template" --command=myweb:hello -- Ada
```

Look for `myweb:hello: Hello Ada` in `result`. `plugin:test` runs only the
named command. It doesn't register the package, save trust or read real
command inputs. For a command that declares requests, supply exactly one
fixture per request ID:

```sh
lando plugin:test "$sdk/automation" --command=garden:report \
  --inputs='{"project":{"name":"fixture","services":["web"]},"release":"v7\n"}'
```

The report should identify `fixture` and version `v7`. A read takes a string,
app info takes a name and service names, and a service command takes
`{"exitCode":0,"stdout":"","stderr":""}`. Use synthetic data, not secrets.

## Package a release

Review [the manifest](example/plugin.json) and [the command](example/index.js).
From the same shell, create a local tarball and test the packaged bytes:

```sh
tar --format=ustar -czf "$demo/garden.tgz" -C "$sdk/example" plugin.json index.js
lando plugin:test "$demo/garden.tgz" --command=garden:greet -- Ada
lando plugin:add "$demo/garden.tgz"
lando plugin:list
```

Distribute the tarball with your release. Omit `index.js` for data-only
plugins. Keep both files at the archive root or both under `package/`.
Use regular UTF-8 files of at most 16 KiB each. The package digest identifies
the two contract files, not the compressed archive.

For npm, add a `package.json` with the same name and version and a `files`
list containing `plugin.json` and, if applicable, `index.js`. Check the
published tarball has those files under `package/`. For Git, commit the
contract files at the repository root. For an HTTPS download, publish
the `.tgz` from `lando plugin:build` and the output of `sha256sum` on it.
Keep the build's `digest` too: users compare it with the installed digest
before granting trust. The archive checksum and package digest differ.

### Install or update a published package

Instead of a local directory, tar or gzipped tar, pass one of these sources
to `lando plugin:add`:

* `@scope/name@1.2.3` or `npm:name@1.2.3` for an exact npm version. Lando
  checks the registry's tarball integrity and the native manifest's name
  and version.
* `https://host/path.git@COMMIT` for a Git repository. Replace `COMMIT`
  with the full 40-digit hexadecimal commit ID, not a branch or tag.
* `https://host/package.tgz --sha256=HEX` for an archive. Replace `HEX`
  with the publisher's SHA-256 of the downloaded file.

For a private npm registry, set `@scope:registry` and the matching
`//host/path/:_authToken` in your user `.npmrc`, not the project's.
The token value can be an environment variable reference such as
`${NPM_TOKEN}`. The disposable shell above clears environment variables.
Use your normal shell and home for your own registry.
For a test registry, pass `--registry=https://host/` on both add and update.
If its CA is private, set `LANDO_TLS_CA_CERTS` to a JSON array of absolute
PEM file paths in the environment of the `lando` process.

Use `lando plugin:update NAME SPEC` to replace a copy with the same
plugin name from any of these sources. An update revokes the old grants,
even if the package digest stays the same. Check the version and digest
with `lando plugin:list` before approving it again. Both commands accept
`--offline` for previously cached remote sources. If the cache misses,
retry online with the same source and registry.

### Keep two apps on different releases

Add the first release normally. In each app, replace the bare name with
`"@garden/tools@sha256:HEX"` in `x-lando-plugins`. Use the 64 lowercase
hex digits of the package digest, not the archive checksum. A bare name
still selects the first release.

To try another release without changing those apps:

```sh
lando plugin:update @garden/tools ./garden-2.0.0.tgz --stage
lando plugin:list
read -rp 'Reviewed new package digest: ' next
lando plugin:trust @garden/tools --digest="$next"
```

Compare the new entry in `releases` with the publisher's digest and inspect
the files before recording review. Change just the trial app's pin. From
its root, run `lando plugin:trust @garden/tools --digest="$next" --app="$(pwd -P)"`.
Review effects and the resulting service plan again. Switch back by restoring
the previous pin. A pin never bypasses a higher-priority installation,
and an unavailable digest never selects another version.

Staging works for copies, not links. It keeps up to 16 additional releases
within the registry's 4 MiB limit. Once staged, use `--stage` for further
updates. Ordinary replacement is refused. Revocation and removal affect
**all releases in that scope**, including other apps using that registration.

## Select and approve the package for one app

The [example Landofile](example/.lando.yml) you copied selects the package:

```yaml
x-lando-plugins: ["@garden/tools"]
```

Put this top-level list in the Landofile or a local layer such as
`.lando.local.yml`. Lando uses the resolved list. Installation doesn't
activate the package, and a project can't approve it.

Declare input names in `commands[].flags`, for example `["lang"]`. Use
`--lang=fr`, not `--lang fr` or `--lang`. Each flag takes one string and
can appear once. `--` starts literal arguments. For example, pass
`-- -- --lang=fr` to `plugin:test` to give the command the literal argument
`--lang=fr`. Global controls such as `format`, `help`, `json` and `renderer`
and the host's `allow-request` are reserved. Read `format` directly from
the command input instead of declaring a flag. Installed help and completion
use the same descriptor without running your code.

Check `name`, `scope` and `requested` in `plugin:list`. After reviewing the
files, run each `read` line separately and paste the indicated digest.
The first grant records your review. The second activates that digest
for this app root.

```sh
read -rp 'Package digest: ' digest
lando plugin:trust @garden/tools --digest="$digest"
lando plugin:trust @garden/tools --digest="$digest" --app="$(pwd -P)"
lando plugin:list
lando help garden:greet
lando garden:greet --lang=fr Léa
lando plugin:plan
lando app:trust
lando start --dry-run --format=json
```

Look for `"active":true` in the inventory. The plan shows `web` using
`nginx:alpine` on port 80 and `preview` overriding it with `nginx:stable`
on 8080. `plugin:plan --full` shows the redacted plan. `--contributions`
shows only the defaults behind it. The start preview describes desired
state. After a real `lando start`, use `lando info --format=json` to
observe the running app. A planned port alone doesn't publish an endpoint.

When a plugin supplies a service type or matches a service with an app
feature, `start` asks about the effective service alongside any host access.
Check the package digest, image, process, mounts and credential names.
`lando app:trust` saves this review for the project. A new matching service
or a change to an approved service requires approval again. Approving the
project doesn't grant a plugin access to files, variables or service output.
With no terminal, `start` refuses unapproved service changes. After inspecting
the entire plan and its host access, `lando start --trust-project` accepts
that project review and starts the app. It never approves a package or effect.
On update, repeat package review, app activation, effect grants and service
review, even if the action's digest is unchanged.

You can revoke a package while its app is running. If the package loses
approval, goes missing or breaks, `lando info` can still show the recorded
services on the provider that started them. Without a desired plan,
`fileSync.planned` is absent and `pendingChange: false` doesn't mean the
two plans match. With no recorded app, `info` reports the planning error.
`lando stop` and `lando destroy --keep-data --yes` still work. Neither
`start` nor `exec` can use the old plan to bypass a broken selection.

To use another scope, pass `--scope=app` or `--scope=system` to `plugin:add`,
`plugin:update`, each `plugin:trust` and `plugin:remove`. The app copy wins over the user
copy, then the system copy. Lando won't fall back to a lower scope if the
winner lacks approval.

## Grant one action at a time

Read `disclosure` in `lando plugin:list` before copying an effect digest.
File contents and both output streams of a command can contain private
data, even after redaction. The grant lets the worker see that data.
For a resolver, `environmentInputs` lists exact service environment names.
Grant the `resolve-environment` effect only if the named service's value
and future values at that site are safe to share. No host account details
or other service settings accompany these values.

To try [the automation package](automation/plugin.json), replace the plugin
list in the demo's `.lando.yml` and add the task selection. Keep both services.

```yaml
x-lando-plugins: ["@garden/tools", "@garden/automation"]
x-lando-post-start: ["@garden/automation#seed"]
```

```sh
lando plugin:add "$sdk/automation"
lando plugin:list
```

Review `@garden/automation` and its [code](automation/index.js). Paste its
package digest, then the two `effects[].digest` values for `garden:report`
in request order: `project`, then `release`. These approvals allow the
command to see the app name, service names and up to 128 bytes of `release.txt`.

```sh
read -rp 'Automation package digest: ' digest
lando plugin:trust @garden/automation --digest="$digest"
lando plugin:trust @garden/automation --digest="$digest" --app="$(pwd -P)"
read -rp 'Project effect digest: ' project
read -rp 'Release effect digest: ' release
lando plugin:trust @garden/automation --digest="$digest" --app="$(pwd -P)" --effects="$project"
lando plugin:trust @garden/automation --digest="$digest" --app="$(pwd -P)" --effects="$release"
printf 'v4.2\n' > release.txt
lando garden:report --allow-request=project --allow-request=release --format=json
lando plugin:plan --full
```

Check the report for `v4.2`. Each invocation still needs both `--allow-request`
flags. In the plan, `extensions["@lando/sdk/post-start"]` shows `seed` as
unapproved. Review its service and argv before granting the separate
`post-start` effect with the same `--effects` syntax. Replan to check
`approved`. Approval doesn't run the task.

## Run actions in a service

The demo above needs no engine. For live actions, use a Linux x64 build
with the container helper and a managed Lando engine. Review any script
the action calls: approving `./bin/seed` approves that command, not the
contents of a file in your checkout. The demo doesn't supply that script.

* **Post-start tasks:** `lando start` refuses an unapproved selection before
  applying it. Each selected task runs once on every start or restart, even
  when Lando keeps the containers. Make `seed` safe to repeat. If it fails,
  Lando skips later tasks and reports failure without undoing the start.
* **Command inputs:** after starting the app, grant the `garden:version`
  effect from `lando plugin:list`. Run `lando garden:version --allow-request=nginx`
  to read `nginx -v` from `web`. The grant alone doesn't authorize a read
  on every invocation.
* **Tooling:** find the command in `extensions["@lando/sdk/tooling"]` in
  `lando plugin:plan --full`. Review its owner, service, argv, user and
  directory. Grant that entry's `effect` with `--effects` on the owner's
  `plugin:trust` command, then invoke the tool without extra arguments.

Lando checks the running service against the applied plan. If the app
definition or plugin changes, review the new plan and grants before
starting again. Each action has a 32 KiB limit across stdout and stderr
and shares the invocation's two seconds of SDK time. Image pulls don't
count against that time.

## Develop against a checkout

Replace the installed copy with a user link. Removal revokes its grants.

```sh
lando plugin:remove @garden/tools
lando plugin:link "$sdk/example"
lando plugin:list
```

Repeat review and activation for the link. If either file changes, the old
digest won't authorize the new bytes. On `PluginUntrustedError` or
`PluginConcurrentChangeError`, inspect the files and current digest again.
`plugin:trust revoke @garden/tools` withdraws consent without removing the
link. `plugin:unlink @garden/tools` removes it. To disable a package by
name, list it in `disablePlugins` in your user configuration.

## Choose a service example

The [outside ports](ports/README.md) show how to declare an HTTP route and
service-owned storage, wire PHP senders to an SMTP receiver, contribute
a read-only doctor check, render explicit template input and observe a
lifecycle command. The mail comparison checks the full plan and sends
real mail through the installed service.

Copy the example's `.lando.yml` into the demo, install its directory and
repeat review and activation for the package it selects. Unselected
packages don't contribute, even when installed and reviewed.

* [Mailpit](mail/plugin.json) declares an image, SMTP and web listeners,
  environment and a health check without JavaScript.
* [PostgreSQL](endpoint-postgres/plugin.json) extends the built-in family,
  adds an HTTP endpoint to `web` and copies the inherited password reference
  into `CLIENT_PASSWORD`. Both password fields stay redacted in CLI output.
* [Release resolver](resolver/index.js) distinguishes a missing `release.txt`
  from an empty one. Grant its `resolve` effect for `release-web` and
  `release.txt`, then permit that read on the invocation:

```sh
printf 'v4\n' > release.txt
lando plugin:plan --allow-file=release-web:release.txt --full
```

Look for `RELEASE` set to `v4`. Project reads reject symlinks and oversized
files. This plugin path also refuses Landofile dependencies on host
environment values or includes.

See [the contract](CONTRACT.md) for limits and host responsibilities,
[the installed tests](test/native_plugins.py) for failure cases and
[the plan tests](test/installed_plans.py) for expected service behavior.
[The MailHog release test](test/author.py) packages a data-only type,
adds `mail:flush` tooling and checks the seed grant across two apps.
The [live test](test/live.py) sends a message over SMTP, empties the inbox
with `lando mail:flush` and checks that a second start adds one message.
