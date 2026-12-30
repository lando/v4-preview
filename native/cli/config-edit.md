# Scoped local app-name edit on Linux

The root CLI accepts `app:config set name NAME --local --format=json` and
`app:config:unset name --local --format=json` along with their corresponding
subcommand or colon forms. Put `--dry-run` between `--local` and the format.
The exact query `app:config get name --jq .result.value` returns the observed
effective name. It does not evaluate general jq. The pinned empty-recipe
Landofile also supports the exact JSON view used before the first edit.

This slice is limited to an ordinary Linux process in its own mode-0700
project directory below `/tmp` and an explicit telemetry opt-out. It admits
a literal name-only canonical file or the pinned bundled empty-recipe
structure. The physical cwd must pass the bundled Template path guard. It excludes
case-insensitive `.git` components and adjacent `.lando/scripts` components.
Other layers and environment files refuse. An existing local file
must be empty or in the exact `name: NAME` form and have mode 0600. Names are
bounded public slugs. Only `.lando.local.yml` is published. Unset writes an
empty override, preserving the inherited canonical name. A repeated set,
a repeated unset or a dry run never stages a file. Invalid input and state
conflicts receive a generic refusal. The fixed historical typo `--locla`
retains its exact diagnostic.

The filesystem boundary verifies the named cwd against a pinned directory
descriptor and observes non-symlink, singly linked, owned source files. It
compares bytes and filesystem identity again under an exclusive directory
lock before publication. The lock coordinates native edits. Creation uses
no-replace linking of an anonymous temporary inode. Replacement uses an
exclusive temporary name and atomic rename after staging and rechecking.
The file is synced before publication. After link or rename succeeds, the
directory is synced and the named result is checked against the staged
inode and bytes. The canonical source and physical directory binding are
also rechecked. Failure in this phase returns
`LocalConfigPublicationUncertainError` and leaves the publication in place.
Linux rename offers no compare-and-swap against a noncooperating same-user
writer in the final check-to-rename interval. Successful verification is an
observation and cannot prove continuous ownership afterward. Interruption
after linking the temporary name can leave a private staging file.

Run `python3 -B native/test-config-edit.py native/dist/lando REFERENCE_LANDO`
with the pinned historical TypeScript reference and its adjacent source
receipt. That executable performs init in the disposable fixture. The native
test starts from the generated Landofile and compares edit and query behavior,
including source and unrelated-file preservation and a deterministic stale
override during staging. The test also injects file and directory sync
failures and replaces the observed bytes during directory sync. Native init,
broader authored edits, provider
lifecycle, and the historical full workflow score remain separate.
