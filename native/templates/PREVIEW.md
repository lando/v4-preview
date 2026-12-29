# Existing-project fixture preview

Run `dist/preview` with a complete, authorized synthetic snapshot on stdin.
It has only Stdio. No project reader, environment access, publication
service or apply mode is linked into this route. Never supply live data.
The executable ignores argv. The host interface is
`preview.plan(input: Snapshot) -> str fails { Invalid }` with no capabilities.

```sh
echo '{"template":"redis","project":"shop","instance":"cache","service":"","files":[]}' | dist/preview
```

The input limit is 65,536 bytes. Use compact UTF-8 JSON in the displayed
field order with optional trailing whitespace. For each regular file supply
`path`, `kind` ("file"), `mode` ("0600" or "0644"), `digest` (lowercase
SHA-256 hex) and `content`, in that order. Each body has a 16 KiB limit.
Only `.lando.yml` and `.lando/<instance>.yml` may occur, once each.
Omission means the fixture asserts absence. A snapshot cannot prove
absence, parent directory safety, ownership, link counts or completeness.

Use `redis` or `mailpit`, the project basename, and an explicit instance.
Names are lowercase ASCII identifiers up to 63 bytes, starting with a
letter, optionally containing digits and internal hyphens. Some ambiguous
YAML tokens, reserved app names and device stems are refused. For Redis,
an empty service selects the primary, web or first service, or leaves Redis
unbound if none exist. For Mailpit leave service empty.

The planner feeds the supplied bytes to `config.parse` with zero capabilities.
It checks the authored nodes against a template-specific allowlist and
compares their permitted spelling with the input. This keeps quoted names,
comments, aliases and directives out of the snapshot even when YAML would
normalize them. It never folds layers, loads includes or emits parser diagnostics.

The restricted LF-terminated root grammar accepts name, optional
`lando: "^4"`, optional primary, up to 32 services in any top-level order. Each
field may occur only once. One include for this instance may follow as the
final field. Service order and original bytes are preserved. Use the layout in
`test_add_reference.py`. Services require type and may have acyclic
depends_on, Mailpit mailFrom false, LOG_LEVEL debug or synthetic Redis
URLs. This parser does no general schema or service validation. It refuses
other layers, comments, arbitrary environment values, scripts, recipe
configurations and additional includes. It never follows an include.

## Reading a plan

`result` corresponds to the successful bundled dry run with project and
destination reduced to the basename. `preconditions` includes kind, mode
and digest for both targets even on a no-op. `writes` contains the exact
proposed text in receipt order. `result.files` gives the resulting mode,
digest, length and added lines. A missing root gets a minimal document.
An existing one retains its bytes and mode and gains the missing include.
An exact fragment can be linked, a missing fragment restored and a complete
pair repeated without changes. A different fragment stops the entire plan.
Failures return status 1, a tag and remediation with no partial plan.

`applyEnabled` is always false. Bundled approval metadata describes the
reference dry run only. No recipe migration, producer or ownership change
is authorized. Future writes require independent source and scope consent,
a trusted project handle, a complete authorized inventory, revalidation
under lock and managed-file recovery for both paths. Never pass these
bytes to the new-folder publication service.
