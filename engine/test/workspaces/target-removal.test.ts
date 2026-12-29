import { expect, test } from "bun:test";
import { readFile, readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { StateStoreError, WorkspaceRemoveRefusedError } from "@lando/sdk/errors";
import { Effect, type Scope } from "effect";
import type { WorkspaceOrigin } from "../../src/workspaces/capabilities.ts";
import type { WorkspaceIntent } from "../../src/workspaces/intent.ts";
import type { WorkspaceStep } from "../../src/workspaces/state.ts";
import { commit, fixture } from "./target-fixture.ts";

const check = <E>(body: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(body));
type Fixture = Effect.Success<ReturnType<typeof fixture>>;

const prepareStoppedRemoval = (h: Fixture, create = h.create("one"), origin: WorkspaceOrigin = h.origin) =>
  Effect.gen(function* () {
    yield* h.run(create, origin);
    const base = {
      scope: create.scope,
      machine: create.machine,
      workspaceId: create.workspaceId,
      name: create.name,
    };
    yield* h.run({ ...base, method: "stop", requestId: "stop-one", generation: 1 }, origin);
    return { ...base, method: "remove", requestId: "remove-one", generation: 2 } satisfies WorkspaceIntent;
  });

const offeredSource = (h: Fixture) =>
  Effect.gen(function* () {
    const offer = { label: "test-offer", generation: "first" };
    yield* h.target.publishOffer({
      ...offer,
      repository: h.repository,
      maxWorkspaces: 2,
      maxTransferBytes: 32 * 1024 ** 2,
      requireWorkspaceTrust: false,
      allow: [],
    });
    const scope = { installationId: "client-1", projectId: "clone-1", offer };
    return {
      offer,
      create: { ...h.create("one"), scope },
      origin: { origin: "ssh", installationId: scope.installationId } as const,
    };
  });

test("reports HEAD after a dirty removal refusal without changing locks or target state", () =>
  check(
    Effect.gen(function* () {
      const h = yield* fixture({
        guards: () =>
          Effect.fail(
            new WorkspaceRemoveRefusedError({
              reason: "dirty",
              message: "Secret owner diagnostic",
              remediation: "Preserve the changes.",
            }),
          ),
      });
      const remove = yield* prepareStoppedRemoval(h);
      const refusal = yield* Effect.result(h.run(remove));
      expect(refusal).toMatchObject({
        _tag: "Failure",
        failure: {
          _tag: "WorkspaceRemoveRefusedError",
          reason: "dirty",
          context: { receipt: { delivery: "settled", workspace: { generation: 2, state: "stopped" } } },
        },
      });
      const locks = join(h.root, "operation-locks");
      const file = join(h.root, "workspaces", "target.json");
      const snapshot = Effect.promise(async () => {
        const capture = async (path: string) => {
          const { ino, mtimeMs, ctimeMs } = await stat(path);
          return { ino, mtimeMs, ctimeMs, contents: await readFile(path, "utf8") };
        };
        const names = (await readdir(locks)).sort();
        return {
          target: await capture(file),
          sentinels: await Promise.all(names.map(async (name) => [name, await capture(join(locks, name))])),
        };
      });
      const before = yield* snapshot;
      const status = yield* h.target.status({
        origin: h.origin,
        scope: remove.scope,
        workspaceId: remove.workspaceId,
        requestId: remove.requestId,
      });
      expect(status).toMatchObject({
        workspace: { generation: 2, state: "stopped", headCommit: commit },
        pending: { requestId: remove.requestId, delivery: "settled" },
      });
      expect(yield* snapshot).toEqual(before);
      expect(yield* Effect.result(h.run(remove))).toEqual(refusal);
      expect([...h.deleted]).toEqual([]);
      expect([...h.worktrees]).toEqual(["one"]);
      expect(yield* Effect.promise(() => readFile(file, "utf8"))).not.toContain("Secret owner diagnostic");
    }),
  ));

test("retains completing removal after revoked offer retirement and never replays an older create", () =>
  check(
    Effect.gen(function* () {
      const h = yield* fixture();
      const { offer, create, origin } = yield* offeredSource(h);
      yield* h.run(create, origin);
      yield* h.target.revokeOffer(offer.label);
      const base = { scope: create.scope, machine: h.machine, workspaceId: "one", name: "one" };
      yield* h.run({ ...base, method: "stop", requestId: "stop-one", generation: 1 }, origin);
      const remove = { ...base, method: "remove", requestId: "remove-one", generation: 2 } as const;
      const finished = yield* h.run(remove, origin);
      expect(yield* h.run(remove, origin)).toEqual(finished);
      expect(yield* Effect.result(h.run(create, origin))).toMatchObject({
        _tag: "Failure",
        failure: { reason: "removed" },
      });
      expect(
        yield* Effect.result(h.run({ ...remove, preservedCommit: create.commit }, origin)),
      ).toMatchObject({ _tag: "Failure", failure: { reason: "intent-changed" } });
      expect([...h.worktrees]).toEqual([]);
    }),
  ));

test("resuming the same SSH remove after destroy loses its acknowledgment prunes without destroying again", () =>
  check(
    Effect.gen(function* () {
      const deletion: WorkspaceStep[] = [];
      const h = yield* fixture({
        after: ({ entry }) =>
          Effect.gen(function* () {
            if (entry.step === "destroy") {
              deletion.push(entry.step);
              return yield* new StateStoreError({
                reason: "io",
                operation: "mutate",
                remediation: "Retry later.",
              });
            }
            if (entry.step === "prune") deletion.push(entry.step);
          }),
      });
      const { create, origin } = yield* offeredSource(h);
      const remove = yield* prepareStoppedRemoval(h, create, origin);
      expect(yield* Effect.result(h.run(remove, origin))).toMatchObject({
        _tag: "Failure",
        failure: { _tag: "StateStoreError", reason: "io" },
      });
      expect([...h.deleted]).toEqual(["one"]);
      expect([...h.worktrees]).toEqual(["one"]);
      const interrupted = yield* h.target.status({
        origin,
        scope: remove.scope,
        workspaceId: remove.workspaceId,
        requestId: remove.requestId,
      });
      expect(interrupted).toMatchObject({
        workspace: { generation: 3, state: "removing" },
        pending: { delivery: "unfinished", completed: [] },
      });

      const finished = yield* h.run(remove, origin);
      expect(finished).toMatchObject({
        delivery: "settled",
        completed: ["destroy", "prune", "clear-staging"],
      });
      expect(deletion).toEqual(["destroy", "prune"]);
      expect([...h.worktrees]).toEqual([]);
      expect(yield* h.run(remove, origin)).toEqual(finished);
    }),
  ));

test.each([
  { step: "destroy", delivery: "settled", state: "stopped", completed: [], removed: [] },
  { step: "prune", delivery: "unfinished", state: "partial", completed: ["destroy"], removed: ["one"] },
] as const)(
  "changed during $step preserves the checkout and settles $state",
  ({ step, delivery, state, completed, removed }) =>
    check(
      Effect.gen(function* () {
        const h = yield* fixture({
          before: ({ entry }) =>
            entry.step === step
              ? Effect.fail(
                  new WorkspaceRemoveRefusedError({
                    reason: "changed",
                    message: "The inspection no longer matches the checkout.",
                    remediation: "Inspect the checkout again before removing it.",
                  }),
                )
              : Effect.void,
        });
        const remove = yield* prepareStoppedRemoval(h);
        expect(yield* Effect.result(h.run(remove))).toMatchObject({
          _tag: "Failure",
          failure: {
            _tag: "WorkspaceRemoveRefusedError",
            reason: "changed",
            context: { receipt: { delivery, completed, workspace: { state, generation: 3 } } },
          },
        });
        const status = yield* h.target.status({
          origin: h.origin,
          scope: remove.scope,
          workspaceId: remove.workspaceId,
          requestId: remove.requestId,
        });
        expect(status).toMatchObject({
          workspace: { state, generation: 3 },
          pending: { delivery, completed },
        });
        expect([...h.deleted]).toEqual([...removed]);
        expect([...h.worktrees]).toEqual(["one"]);
      }),
    ),
);

test("changed after dispatch cannot settle a remove when deletion evidence is unknown", () =>
  check(
    Effect.gen(function* () {
      const h = yield* fixture({
        uncertainEvidenceFor: "destroy",
        after: ({ entry }) =>
          entry.step === "destroy"
            ? Effect.fail(
                new WorkspaceRemoveRefusedError({
                  reason: "changed",
                  message: "The inspection no longer matches the checkout.",
                  remediation: "Inspect the checkout again before removing it.",
                }),
              )
            : Effect.void,
      });
      const remove = yield* prepareStoppedRemoval(h);
      const result = yield* Effect.result(h.run(remove));

      expect(result).toMatchObject({
        _tag: "Failure",
        failure: { reason: "changed", context: { receipt: { delivery: "unfinished" } } },
      });
      expect(yield* Effect.result(h.run(remove))).toMatchObject({
        _tag: "Failure",
        failure: { reason: "outcome-unknown", context: { receipt: { delivery: "unfinished" } } },
      });
      expect([...h.deleted]).toEqual(["one"]);
      expect([...h.worktrees]).toEqual(["one"]);
    }),
  ));
