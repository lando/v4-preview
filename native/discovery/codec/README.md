# Isolated LCAC wire experiment

Run `python3 -B codec/check.py /path/to/reference/checkout` from
native/discovery on Linux with Blood 0.0.26 and Bun 1.5.0. The trusted local
reference needs its preinstalled dependencies, core/dist/lando and adjacent
48d4e9187 build receipt. The runner checks that receipt, binary digest and
key source files. Bun runs the offline test oracle only. The native driver
is built in a private directory with one fixed source and output path.
No shipping route or installed cache uses this package.

## What is compatible

engine/src/cache/command-index.ts writes LCAC followed by unsigned 64-bit
little-endian schema version 26. Its node:v8 serialize call in this Bun
build writes JavaScriptCore structured clone version 14. Standard Node V8
serialization and other JSC versions are outside this test. The payload
itself must also declare schema 26. The codec walks the exact observed
field order, dense array indices, end markers, one-byte string-pool
references and primitive tags. Doubles preserve IEEE-754 bits on the wire.
It rejects trailing input, unsupported tags and versions, oversized counts,
invalid pool references, duplicate keys or services and unknown layouts.

Only static public Ready entries with one service command, optional true
wrapper, empty flags and args, and no additional run features are modeled.
The accepted layout has zero environment names, two absent project files,
empty include, script, referenced-file and version-constraint lists and no
alias policy or collision map. Payload strings must be printable ASCII up
to 1024 bytes. The pool is limited to 255 unique strings, services and
entries to 32 each and the record to 1 MiB. Unsupported valid LCAC
variants are expected to fail. This is not a general clone decoder.

The projected JSON model omits fields whose values are fixed by the codec.
Three real refreshes vary a task in the acceptance app. The oracle checks
upstream decode, re-encode and entries fingerprint. Native decoding must
match its projection. Native encoding from that projection must reproduce
every byte, and upstream decoding must accept the result. A separate test
changes generatedAtMs independently in both encoders and compares bytes.

## Provenance and publication

The native code verifies the empty Names hash and recomputes the entries
fingerprint using the sorted JSON keys in sdk/src/digest/index.ts. The
driver checks build version, exact path, size, mtime and the one-layer
sourceContentHash from command-index-source.ts. It requires the YAML file
to be the only child of the private app directory. It assumes the fixture
has no recorded data-name override or external inputs. It carries the
tooling fingerprint, input revision and generated metadata supplied by the
oracle. It cannot independently derive a plan or prove that the model
represents arbitrary authored YAML. No cache record grants authority.

The only publication target is generation.lcac inside the disposable test
tree. The driver validates before writing, self-decodes and uses a mode
0600 sibling temporary file and durable replacement. Rejected inputs must
preserve the previous bytes. This is a single record with no second file to
join. The harness assumes stationary private roots and one writer. It does
not exercise power loss, adversarial replacement or transactions across
upstream named and tooling files. See ../workflow/INTERRUPTION.md for the
separate native JSON recovery test. No migration or gate credit is implied.
