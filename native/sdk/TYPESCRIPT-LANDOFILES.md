# Proposal: evaluate a TypeScript Landofile as one reviewed layer

**Status: design only.** Keep `LandofileTypeScriptUnsupportedError` until
the loader can prove the source snapshot, parser and worker boundary below.
Do not run Bun, Node, a project compiler or an installed plugin to load an app.

## Runtime and result

Keep discovery, layer order and duplicate `.yml` / `.ts` refusal in
`landofile.load`. Start with one self-contained module per selected layer:
a default export of a plain object or a synchronous factory over explicit
JSON facts. Support erasable type annotations through a pinned, syntax-aware
parser in the isolated process. Reject syntax that requires runtime code
generation. Do not strip types with a regular expression or silently parse
the file as JavaScript. Type checking remains an authoring step.

Use the SDK's supervised QuickJS process, not its package registry or
command protocol. Give each layer a fresh worker with no host callbacks.
Charge parsing, evaluation and serialization to the same invocation budget
as any later plugin work. Keep the 16 KiB source, 65,534-byte result,
8 MiB heap, 100,000 dispatch and 500 ms supervised limits. Validate plain
JSON data before serialization, rejecting accessors, cycles, non-finite
numbers and values JSON would drop. Decode the result as an authored layer
with the original source attribution. Run normal composition, validation,
plugin selection and planning. The result cannot grant any permission.

## Review and revocation

Pin the canonical project directory and capture bounded regular files
without following links. Use the shared project approval scope
`typescript:<relativePath>` and `trust.typescript_digest` over physical
sources, exact file hashes, resolution edges and links. For an import-free
layer the entry is the entire closure. Never substitute plugin review or
activation for project approval. Reobserve the root and snapshot under
`trust.approve_project`, check `trust.check_project` again before each
evaluation, and send only the captured bytes. A change or revocation
requires a fresh decision. Don't cache evaluated code or failed decisions.

## Byte cost and refusal policy

At `14c0c277f5`, clean Linux x64 release builds with
`LANDO_BUILD_SDK_ENGINE=off` and `on` measured 7,100,880 and 7,636,856
executable bytes respectively. The **535,976-byte** difference is the
existing worker engine cost, not a TypeScript implementation. Reusing it
adds no second VM. Parser, adapter and notice costs are unknown. Measure
their incremental installed bytes against the enabled build before adoption,
along with cold startup and peak memory. YAML must not launch a worker.

Unlike the TypeScript implementation, initially refuse imports (including
local helpers), `require`, async factories, environment access, shell,
network, filesystem and secrets. Refuse unsupported hosts, unstable reads,
missing approval, invalid results, timeout or exhaustion before any apply.
Identify the layer and reason without printing guest data. Recommend YAML
or a self-contained supported layer, never an ambient-runtime fallback.
Require matching document and plan oracles for accepted layers, plus
changed-byte, moved-root, revocation, timeout and containment tests.
