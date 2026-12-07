---
name: lando-spec-compliance
description: >
  Use when asked to check a Lando change (branch, commit, or working tree)
  against the spec, typically as a read-only subagent reporting to the agent
  that asked. Not for writing or editing the spec, or for general code review.
---

# Check a change against the spec

Report where a change departs from the spec, with evidence, to the agent that asked for the review. That agent decides whether the code or the spec changes; do not choose a side or propose spec wording.

## How to run it

- Read-only: no edits, tests, builds, or codegen. Use read-only git and file reads. Whoever asked for the review acts on the findings.
- Independent: run in a context that did not write the change; if you wrote the change, hand this review to a read-only subagent or a new session.
- The request should name the worktree, the diff range or commit, a short summary of the change, any issue or plan to read, and whether another agent is editing the worktree.

## What the spec is

- The specification tree is the `spec` directory at the worktree root: an index `README.md`, numbered part files, plugin plans, and `ROADMAP.md`. The parts state the intended design, not what is built; `ROADMAP.md` is the canonical record of build status. Code that differs from the parts is a finding. If the tree is absent, say so and stop.
- Start at the index (`README.md`). Its part table maps section-sign numbers to part files, and its topic lookup maps public surfaces and policies to their parts and sections. Section-sign numbers are independent of part file numbers, so resolve them through the index and cite `file:line`, never a section number alone.
- The index conventions bind you: MUST, MUST NOT, SHOULD, and MAY carry RFC 2119 weight, and "deferred" or "not yet implemented" means specified and in scope. Only the non-goal sections put work out of scope. A release stage or roadmap status never excuses a deviation.
- Only files inside the tree may cite it. The `spec-reference` boundary gate rejects literal spec paths and section-sign citations in the files it scans; flag what it cannot see, such as changed code, tests, or docs that send readers to "the spec" or name a part by title. Never suggest citing the spec outside the tree: code, tests, and docs state the rule itself.
- No public Lando v4 release has shipped. Do not flag missing shims or dual paths just to preserve an unreleased interface. Published compatibility guarantees and the readers and migrations a persisted artifact needs still apply.

## Method

1. Pin the target. Work in the worktree the request names (or the current one) and use its range or commit. Without a range or commit, diff against `git merge-base HEAD origin/main` and include untracked files from `git status --short`. If another agent is editing the worktree, review a commit. When you review a commit or range, inspect code and spec at its tip revision with `git show <sha>:<path> | nl -ba` and `git grep -n <pattern> <sha>`, not from the working tree. Record the revision you reviewed.
2. Read the diff itself. The request and the commit messages state intent, not behavior. List every surface the change touches: commands and flags, schemas and result fields, tagged errors and their remediation, events, persisted state and its versions, provider capabilities, lifecycle ordering, defaults, and claims made in guides.
3. Search the whole specification tree for each surface by identifier (error tag, schema name, flag, command id, config key), or for a private helper by the config keys and concepts it serves, then read the governing sections in full. The edited parts and the parts the request names are only a starting point. Most real findings are stale statements in parts nobody edited: catalog tables, error families, persistence tables, cross-references, and the topic lookup.
4. Check three things.
   - Code against spec: every requirement governing a touched surface, with evidence on both sides.
   - Spec upkeep: any spec edits in the change are accurate to the code, consistent with untouched parts, written in the tree's terse normative style, stated in one home with cross-references elsewhere, and free of mechanics that belong in code. Every public contract or invariant the change adds or alters, and any design it needed that the spec lacked, is authored in the owning part, and every spec edit keeps the index current. A public surface the change adds, alters, or removes gets every applicable step of the index's surface change checklist, such as its canonical registry entry and topic lookup row. A change that moves a capability tracked in `ROADMAP.md`, judged by that file's status definitions, updates its row.
   - Guides and recipe or template READMEs in the diff, plus the home guide (`scripts/guides/home-guides.ts`) of each feature whose behavior changed: each claim matches code and spec, the home guide has a scenario for the changed behavior, and nothing works around Lando behavior. When the diff touches a guide or README, load `lando-write-docs` (`.agents/skills/lando-write-docs/SKILL.md`) for its editorial rules only (stay read-only and keep this skill's report format).
5. Separate what the change introduced from drift that predates it. Older drift is a note, not a blocker.

Anchor every claim to a file you opened. Where no spec text governs a behavior, say so instead of inferring a rule: silence is not a prohibition. Leave out style preferences and anything a lint or type gate already enforces. If the request lists questions or flagged decisions, answer each in its order.

## Report

Verdict first. Stay under 60 lines unless the request sets a length.

- **Verdict**: `complies` or `deviates` for the change (pre-existing drift alone still complies), in one or two sentences, naming the reviewed revision and whether working-tree edits were included.
- **Findings**, ordered blocking, should-fix, note. Each states what the spec requires (spec `file:line`, or that the spec is silent), what the change does (code, spec, or guide `file:line`), and whether the change introduced it.
- **Checked and consistent**: one line naming the surfaces you verified, so the caller does not re-check them.
- **Not verified**: what a static read could not establish.

## Re-review

When asked to re-review after fixes, pin the new revision, check each earlier finding against the current diff, and mark it resolved or remaining. A finding is resolved when code, spec, and guides agree, whichever side changed. Look for regressions the fixes introduced. Raise nothing new unless it blocks. Then state the verdict explicitly (`complies`, or `deviates` with the exact `file:line` or counterexample that still violates the spec).
