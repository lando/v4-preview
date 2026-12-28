# Local manifest proposal host

This separate Linux x86-64 program root is for the template and SDK
integration tests. No shipping route, policy store, loader or template
transaction consumes it. The SDK's shipping allowlist remains empty.

## Build from this directory

Use the [proof prerequisites and verified local inputs](../runtime/README.md).
Both builds use the pinned Blood 0.0.26 toolchain. The default build needs
neither a QuickJS archive nor a compiled reference. Output directories
must be new.

```sh
lab_out=$(mktemp -d)
python3 -B build.py --out "$lab_out/off"
python3 -B build.py --out "$lab_out/on" \
  --allow-manifest 8ec2523506c8f1bf7ac26e35dd57874191d1e7e2ee61fd03be4daa0a12a5a9a0 \
  --quickjs "$archive" --baseline "$lab/reference/lando" --source "$lab/source"
printf '%s\n' '{"package":"@acme/demo","variant":"provider","cspace":"acme","description":"Example"}' |
  "$lab_out/on/propose"
```

The empty selection builds a refusal-only binary without QuickJS, FFI or
input parsing. A trusted builder can explicitly allow the single reviewed
manifest digest. The verifier pins the exact manifest bytes including LF,
the script digest within that manifest and the engine archive. Blood
rechecks the compiled allowlist and manifest identity before reading input.
There is no runtime selection field. A digest identifies bytes and cannot
grant permission. This proof assumes a trusted build and a trusted local
caller. It provides no untrusted-code isolation guarantee.

The opt-in host uses the existing Linux bridge and its cooperative limits.
It exposes only stdin and stdout/stderr to the Blood entry point. JS receives
a frozen API version, projection action 2 and the validated variant and
namespace. The host validates the canonical kind and ID returned by the
fixture. Neither guest nor caller can specify a script path or destination.
The greeting and VM test operations have no entry points here. The separate
[clock fixture](../clocks/README.md) is not linked into either program.

## Template handoff

Send one compact JSON object in the example's exact field order, then EOF.
An optional final LF is accepted. The limit including LF is 1,024 bytes.

* `package` is either a name or `@scope/name`, 96 ASCII bytes total. Each
  component starts with a lowercase letter or digit, accepts lowercase
  letters, digits, dots, underscores and hyphens, and excludes `..`.
* `variant` is one of the eight bundled plugin variants. `cspace` matches
  `[a-z][a-z0-9-]{0,31}`.
* `description` is nonblank printable ASCII up to 256 bytes, excluding
  double quotes and backslashes. This restricted subset has deterministic
  reference YAML quoting. Other inputs fail without echoing the document.

A successful reply is one compact JSON line with fields in this order.

| Field | Verification by the template owner |
| --- | --- |
| api | Require integer 1 |
| manifestDigest, scriptDigest | Compare to independently approved package identities |
| answersDigest | SHA-256 of canonical compact input bytes without LF |
| path | Require exactly `plugin.yaml` |
| content | UTF-8 file text including one final LF |
| byteLength, digest | Recompute from decoded content and compare with the approved plan |

All digests are lowercase hex without a prefix. Bind the **answers** as well
as the file receipt. Bare and recipe can have identical file bytes. The
consumer must reject a stale plan, unexpected fields or a different package
even if the supplied content matches its own digest. `test_proposals.py`
contains the synthetic consumer and uses independent compiled dry-run
receipts. It writes no project. Templates retain ownership of questions,
consent, paths, file modes, transaction state and publication. Never execute
the literal API 4 entry path in the proposed text.

Failure returns no stdout. Empty policy, invalid or oversized answers exit
2. Projection or output failures exit 1. The builder checks disabled
requests, malformed inputs, all eight reference variants and three extra
answer sets, mutated receipts and cross-variant replay. Compilation and
fixture measurements are local only. No other operating system or CPU
architecture has been qualified for this host.
