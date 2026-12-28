# Proposed SDK handoff for installed command completion

The SDK owns observation and selection. Discovery owns spelling resolution,
cursor parsing and protocol output. Keep the adapter out of the workspace
and CLI until the following source checks can be demonstrated end to end.

For each request the trusted caller passes the generated product version,
resolved roots, current application identity (or outside), and an optional
InstalledSnapshot to complete_with_metadata. A missing snapshot contributes
no installed names. The snapshot represents one immutable invocation and
must never be accepted from a project, argv, cache or plugin assertion.

The SDK should bind the snapshot to canonical installation roots, effective
disable and alias policy, source tier, registry bytes, canonical package
identity and manifest bytes. Include absent inputs. Check all sources again
before reuse or discard the snapshot after one invocation. Observe the
system, user and optional app registries separately. A malformed source
loses its own contribution. An uncertain observation must not mint proof.
Never load plugin code. Preserve the first slot for each plugin name,
replace its contents at higher precedence, then award each canonical ID to
its first selected owner. Apply disable policy before awarding IDs. Include
bundled owners in selection and reject built-in collisions.

Supply owner, source, canonical ID, summary, ordered aliases and visibility.
Separate accepted names from suggestions. For later input completion,
supply only current, bounded parameter metadata with matching implementation
identity. An absent or stale input projection cannot supply values or flags.
Discovery must not infer installation completeness, execution authority or
trust from any of these fields. App cache freshness remains independent.

Reference contracts live in core/src/cli/plugin-command-inputs.ts,
engine/src/plugins/manifest-selection.ts, engine/src/commands/plugin-command-claims.ts
and core/src/cli/completion. The public SDK at the reviewed base supports
compiled metadata only. A synthetic comparison cannot qualify live routing.
