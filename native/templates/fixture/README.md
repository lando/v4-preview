# Existing-project transaction model

Run `./build.sh` and `python3 -B -m unittest -v test_transaction` from
`native/templates`. The test compiles an isolated Blood 0.0.26 probe in a
temporary directory. Only the probe has Stdio. The model is a pure function.
Neither ships with the preview or creation executable. No host writer,
project reader, plugin, script or service is available to the model.

## Protocol

Use the synthetic examples in [test_transaction.py](../test_transaction.py).
The input is one compact JSON object up to 128 KiB. The required fields in
order are `action`, `reviewed`, `current`, `decision`, `scope` and `fault`.
Each state contains an anchor starting with `fixture-`, a generation, a
pending flag, four ownership labels and a [preview snapshot](../PREVIEW.md).
The anchor represents a particular fixture independently of the basename.
The project must be owned by `project`. Its .lando directory, root and
fragment must be owned by `project` or explicitly `missing`, consistent with
the file inventory. A matching fragment never overrides a foreign owner.
A pending operation blocks review. No other template or extra file is accepted.

1. For `review`, supply the same state twice, empty decision and scope,
   and fault `none`. The response includes the ordinary preview. Its scope
   binds a versioned files-only domain, the bundled declaration pin, the
   exact state and the full preview including read conditions and receipts.
   File order is significant. The scope is a correlation key anyone can
   recompute. The model cannot authenticate an approver or grant permission.
2. For `simulate`, supply that scope and `approve-fixture-files`. The model
   recomputes the proposal. It accepts no caller-provided writes. It stages
   the fragment then the root on a private copy, skipping unchanged paths.
   An existing root keeps its mode. The complete current state must equal
   the reviewed state, even for a no-op or a rollback. Drift returns only
   an error so the caller retains its own current state.
3. A changed result advances the generation once and must pass a second
   preflight with no remaining edits. A repeat with fresh review returns
   `unchanged` without advancing. The maximum generation is 4,294,967,295.
   Faults `after-fragment`, `after-root` and `before-swap` discard the private
   copy. Rollback returns the original state with no committed receipts.
   A fault naming an absent stage is refused.

Every response declares `fixtureOnly=true` and `applyEnabled=false`.
The caller may discard or reuse synthetic states. A stateless function
cannot prevent replay of an old state, verify real directory identities
or ownership, observe concurrent writers, take locks or recover crashes.

The reference uses `core/src/cli/templates/files.ts` and
`managed-file/src/batch-recovery.ts` for locked publication and durable
recovery. Discarding a private copy only models a failure before publication.
A real operator must separately establish authority and consent under
`engine/src/templates/consent-policy.ts`. The reference's bundled exemption
does not supply the explicit simulated decision required here.
