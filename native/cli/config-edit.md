# Linux Landofile publication

`app:config:set` and `unset` edit the canonical YAML, or the local YAML
with `--local`. `edit` passes a private copy of the canonical YAML to the
editor. Dry runs and unchanged edits do not stage writes. Set and unset splice
source ranges; they refuse if reparsing those bytes does not yield the intended
authored values. The candidate Landofile is compiled before publication.

The publisher pins an owned project directory, including ordinary `0755`
projects. It refuses symlinked, multiply linked, foreign-owned, or insecure
targets, unexpected layers and environment files, and projects under
unprotected writable ancestors. It compares the observed file bytes and
identities again before publishing. An existing file keeps its mode; a new
local file is `0600`. Both the staged file and the directory are synced.

The directory lock coordinates native writers. An external writer can still
replace a target in the final check-to-rename interval. A detected competing
edit fails with `ConfigWriteConflictError`, including if it happened while the
editor was open. Native does not merge concurrent editor changes.

Run `python3 -B native/acceptance/oracle/config-mutations.py NATIVE REFERENCE`
for the generated Landofile comparison. The historical scoped suite
`native/test-config-edit.py` exercises the publisher's staging and sync
boundaries; it uses the older pinned reference.
