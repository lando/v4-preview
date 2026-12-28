# Native config integration

Use `config.document()` to create the arena. `parse` consumes supplied YAML
bytes and source labels. Fold layers using `merge` and call `decode` or
`inspect` on the folded root. The latter resets its output report each time.
A missing root with `inconclusive` set means native coverage or the diagnostic
budget was exhausted. A truncated report holds at most 64 issues. Never infer
success from the list of visible issues alone.

The compiled CLI returns 2 for unsupported inputs, including every string at
the SDK's cron, Git locator, Lando version range, probe URL and deprecation URL
checks. This includes valid values. The strict build still covers only authored
YAML and a subset of SDK behavior. It provides no runtime authorization.
The shape-only `validate` function skips assignment and transformation stages.
The CLI's `validate` command uses `decode`.

Run `./check.sh` with Blood 0.0.26 and the repository's Bun dependencies.
It compares the checked-in strict schema with the generated projection and
builds a second experimental executable only in disposable storage. Counts
prefixed with `experimental.` characterize cases the strict binary refused.
Never distribute that executable or substitute its output after a refusal.

## Planned package split

The current package grants Fs, Stdio and Env because it includes the CLI.
The following coordinated migration was tested in a disposable workspace.

1. Keep the `config` namespace, pinned YAML dependency and all Blood files
   except `main.blood` in the pure package. Set `caps: []`, remove the entry
   point and inherit the Blood pin from the workspace.
2. Move `main.blood` to a sibling `configcli` package with entry
   `configcli.main`, capabilities `[.Fs, .Stdio, .Env]` and dependency
   `Dep { name: "config", caps: [] }`. Qualify pure symbols and rename the
   local variable shadowing `config`. Expose the diagnostic, syntax and
   unsupported constructors or construct equivalent diagnostics in the CLI.
3. Migrate filesystem callers of `config.directory` to `configcli.directory`.
   Discovery can instead supply bytes to the pure API with the same zero-capability
   dependency. It owns any file acquisition.
4. Coordinate both workspace member entries, the workspace YAML lock and the
   standalone check script together. Rebuild both CLI variants and retain a
   zero-capability consumer test for parse, merge, decode and JSON projection.
