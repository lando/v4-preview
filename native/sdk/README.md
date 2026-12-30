# Write a native Lando plugin

Start with [the template](template). A plugin is a `plugin.json` manifest
and, only if it needs code, an `index.js` expression. Lando does not run
package scripts, install dependencies or import modules. These examples
use the Linux x64 build from `native/`. Other hosts are not qualified yet.

## Try a command without installing it

Run these commands from `native/` in a shell with a disposable home.
The example uses an isolated app so it won't pick up your project settings.

```sh
bin="$PWD/dist/lando"
sdk="$PWD/sdk"
demo=$(mktemp -d)
mkdir "$demo/home" "$demo/app"
cp "$sdk/example/.lando.yml" "$demo/app/"
cd "$demo/app"
lando() { env -i HOME="$demo/home" PATH=/usr/bin:/bin LANDO_SYSTEM_PLUGIN_ROOT="$demo/system" "$bin" "$@"; }
lando plugin:test "$sdk/template" -- Ada
```

Look for `myweb:hello: Hello Ada` in `results`. `plugin:test` runs each
command with the same arguments, lists the declared service types and
leaves no registration. It denies host requests and does not run resolvers.

## Install and inspect a plugin

```sh
lando plugin:add "$sdk/example"
lando plugin:list
lando plugin:trust @garden/tools
lando help garden:greet
lando garden:greet --lang=fr Léa
lando garden:greet Ada --format=json
lando plugin:plan
```

Review [the manifest](example/plugin.json) and [the code](example/index.js)
before granting trust. Until then the command is unavailable and the app
cannot plan its `garden` services. The plan shows `web` using the default
`nginx:alpine` on port 80 and `preview` overriding it with `nginx:stable`
on 8080. Use `plugin:plan --full` for the redacted plan.

`plugin:add` copies the two plugin files from a local directory, tar or
gzipped tar. It refuses network sources. To develop against a checkout,
replace the copy with a user link:

```sh
lando plugin:remove @garden/tools
lando plugin:link "$sdk/example"
lando plugin:trust @garden/tools
lando garden:greet Ada
lando plugin:unlink @garden/tools
```

Changing either linked file invalidates consent. Review changes before
running `plugin:trust` again. `plugin:trust revoke @garden/tools` withdraws
consent without removing a registration. To disable a package, put its
name in `disablePlugins` in user configuration.

Use `--scope=app` or `--scope=system` on both `plugin:add` and the separate
`plugin:trust` command for a non-user install. An app registration takes
precedence over the user copy, which takes precedence over the system copy.
An untrusted winner does not expose a lower-priority copy.

## Choose a service example

Each example has its own `.lando.yml`. Copy it into the disposable app
and install the matching directory. Remove the previous example first:
an app feature can affect services from other packages.

* [Mailpit](mail/plugin.json) declares an image, SMTP and web listeners,
  environment and a health check without JavaScript.
* [PostgreSQL](endpoint-postgres/plugin.json) extends the built-in family,
  adds an HTTP endpoint to `web` and copies the inherited password reference
  into `CLIENT_PASSWORD`. Both password fields stay redacted in CLI output.
* [Release resolver](resolver/index.js) distinguishes a missing `release.txt`
  from an empty one. The file must be declared and separately authorized:

```sh
cp "$sdk/resolver/.lando.yml" .lando.yml
lando plugin:add "$sdk/resolver" --trust
printf 'v4\n' > release.txt
lando plugin:plan --allow-file=release-web:release.txt --full
lando plugin:remove @garden/release
```

Look for `RELEASE` set to `v4`. Use `--contributions` instead of `--full`
to inspect edits before planner validation. This diagnostic is not a plan.
The CLI adapter accepts a single Landofile, not recipes or layered sources.
It also refuses projects with `package.json` or `.yarnrc.yml`.

## Request app data and observe the result

```sh
cp "$sdk/example/.lando.yml" .lando.yml
lando plugin:add "$sdk/example" --trust
lando plugin:add "$sdk/automation" --trust
lando garden:report --allow-request=project --allow-request=release --format=json
lando plugin:remove @garden/automation
lando plugin:remove @garden/tools
```

[The report command](automation/index.js) requests app information and
then reads `release.txt`. Each approval permits one named request. A fresh
worker resumes with `state` and `reply`. The terminal subscriber adds a
notice to `warnings` and sees only the event family, command and success
flag. It cannot read the command's output.

`garden:version` requires a host that binds `sdk.ServiceExec` to an applied
app and provider. The [integration host](live/build.sh) supplies this
binding. The normal CLI refuses it with `PluginCapabilityError`.

See [the contract](CONTRACT.md) for limits and host responsibilities,
[the installed tests](test/native_plugins.py) for failure cases and
[the plan tests](test/installed_plans.py) for expected service behavior.
The [v1 experiments](LEGACY.md) are separate from the installed API.
