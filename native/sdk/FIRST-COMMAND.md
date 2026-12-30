# Build your first native Lando command

Create `herbs:hello` in an empty folder and try it in a disposable app.
Use Bash on Linux x64 with the native `lando` binary on your `PATH`.
You don't need Bun, a container engine or an existing app.

## Create the package

Run these commands on your host. The shell function keeps the registration
and approvals in a temporary home for this session.

```sh
bin=$(command -v lando)
demo=$(mktemp -d)
mkdir "$demo/home"
cd "$demo"
lando() {
  env -i HOME="$demo/home" PATH=/usr/bin:/bin LANDO_TELEMETRY=0 \
    LANDO_SYSTEM_PLUGIN_ROOT="$demo/system" "$bin" "$@"
}
lando plugin:new herbs
cd herbs
cat plugin.json index.js .lando.yml
```

`plugin.json` declares `herbs:hello`. The function in `index.js` returns
both terminal text and a machine-readable result. The generated Landofile
selects `herbs` for this app but doesn't grant permission to run it.

## Test the checkout and the release

```sh
lando meta:plugin:test
lando meta:plugin:build
lando plugin:test plugin-*.tgz --command=herbs:hello -- Ada
```

Look for `herbs:hello: Hello world` in the first result and
`herbs:hello: Hello Ada` in the last. With several commands, specify
`--command=ID` instead of relying on the single-command default.
Build validates the manifest and packages only `plugin.json` and `index.js`.
It doesn't run JavaScript. After an edit, test the exact path printed by
build rather than a wildcard that matches multiple releases.

## Link and approve the command

```sh
lando meta:plugin:link
lando plugin:list
```

Check that `herbs` is linked and requested, but inactive. Compare the
digest with the build result. If the files you reviewed haven't changed,
run the next line separately and paste that digest at the prompt.

```sh
read -rp 'Reviewed package digest: ' digest
```

Record the review, then authorize that version for this app only:

```sh
lando plugin:trust herbs --digest="$digest"
lando plugin:trust herbs --digest="$digest" --app="$(pwd -P)"
lando help herbs:hello
lando herbs:hello Ada
```

The last command prints `herbs:hello: Hello Ada`. Try changing `Hello` in
`index.js`. Test again, review the new digest in `lando plugin:list` and
repeat both grants. A link follows edits, but your approval doesn't.

If `PluginManifestError` names a field or a line and column, compare
`plugin.json` with `lando plugin:schema`. If `PluginStorageError` appears,
check that the package and its files belong to you, aren't symlinks and
aren't writable by other users. `plugin:new` requires a new directory.

## Unlink the checkout

```sh
lando plugin:unlink herbs
lando plugin:list
unset -f lando
```

The list should be empty. Your files and release remain in `$demo/herbs`.
For service types and commands that request app data, see the
[native plugin guide](README.md).
