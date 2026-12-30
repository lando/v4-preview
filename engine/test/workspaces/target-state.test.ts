import { expect, test } from "bun:test";
import { writeFile } from "node:fs/promises";
import { StateStoreError } from "@lando/sdk/errors";
import { Deferred, Effect, Fiber, type Scope } from "effect";
import { TestClock } from "effect/testing";
import { intentDigest } from "../../src/workspaces/intent.ts";
import { openWorkspaceTarget, workspaceInstallationId } from "../../src/workspaces/state.ts";
import { fixture } from "./target-fixture.ts";

const check = <E>(body: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(body));

test("a sweep releases stopped and expired claims but preserves busy and unobserved ones", () =>
  check(
    Effect.gen(function* () {
      const h = yield* fixture({
        observe: ({ id, state }) =>
          id === "unreachable" && state === "running"
            ? Effect.fail(new StateStoreError({ reason: "io", operation: "observe", remediation: "Retry." }))
            : undefined,
      });
      const access = { origin: h.origin, scope: h.scope };
      yield* h.run({ ...h.create("unreachable"), cpus: 1 });
      yield* h.run({ ...h.create("outside"), cpus: 1 });
      yield* h.run({ ...h.create("locked"), cpus: 1, ttlMs: 10_000 });
      yield* h.run({ ...h.create("expired"), cpus: 1, ttlMs: 10_000 });
      const entered = yield* Deferred.make<void>();
      const use = yield* Effect.forkScoped(
        h.target.withUse({ ...access, workspaceId: "locked", kind: "exec" }, () =>
          Deferred.succeed(entered, undefined).pipe(Effect.andThen(Effect.never)),
        ),
      );
      yield* Deferred.await(entered);
      h.running.delete("outside");
      yield* TestClock.adjust("11 seconds");

      const admitted = yield* h.run({ ...h.create("incoming"), cpus: 2 });

      expect(admitted.warnings).toEqual(["reconcile-failed"]);
      expect(h.running).toEqual(new Set(["unreachable", "locked", "incoming"]));
      const rows = yield* h.target.list(access);
      expect(
        Object.fromEntries(
          rows.map((row) => [row.workspaceId, [row.state, row.generation, row.claim?.cpus]]),
        ),
      ).toEqual({
        unreachable: ["running", 1, 1],
        outside: ["stopped", 1, undefined],
        locked: ["running", 1, 1],
        expired: ["stopped", 1, undefined],
        incoming: ["running", 1, 2],
      });
      yield* Fiber.interrupt(use);
    }).pipe(Effect.provide(TestClock.layer())),
  ));

test.each(["orphan in-flight journal", "duplicate scoped request", "duplicate current journal"] as const)(
  "a ledger with a superseded stop checkpoint rejects a corrupt %s",
  (variant) =>
    check(
      Effect.gen(function* () {
        const h = yield* fixture({
          before: ({ entry }) =>
            entry.step === "stop"
              ? Effect.fail(new StateStoreError({ reason: "io", operation: "mutate", remediation: "Retry." }))
              : Effect.void,
        });
        const create = h.create("one");
        yield* h.run(create);
        const { workspaceId, name, machine, scope } = create;
        const base = { workspaceId, name, machine, scope };
        const stop = { ...base, method: "stop", requestId: "stop", generation: 1 } as const;
        const next = { ...stop, scope: { ...scope, projectId: "host" }, generation: 2 };
        for (const intent of [stop, next]) {
          expect(yield* Effect.result(h.run(intent))).toMatchObject({
            _tag: "Failure",
            failure: { _tag: "StateStoreError", reason: "io" },
          });
        }
        const bucket = yield* openWorkspaceTarget.pipe(Effect.provide(h.storeContext));
        const state = yield* bucket.get;
        if (!state) throw new Error("Expected a persisted stop journal.");
        const requests = state.requests.map((row) => {
          if (row.result.state !== "checkpoint") return row;
          if (variant === "orphan in-flight journal")
            return { ...row, result: { ...row.result, state: "in-flight" } };
          const intent =
            variant === "duplicate scoped request"
              ? { ...stop, scope: next.scope }
              : { ...stop, generation: next.generation };
          const result = { ...row.result, generation: intent.generation + 1 };
          return { intent, digest: intentDigest(intent), result };
        });
        yield* Effect.promise(() =>
          writeFile(bucket.path, JSON.stringify({ version: 1, data: { ...state, requests } })),
        );

        expect(yield* Effect.result(bucket.get)).toMatchObject({
          _tag: "Failure",
          failure: { _tag: "StateStoreError", reason: "decode" },
        });
      }),
    ),
);

test("loss of a recorded create refusal fails closed instead of replaying success", () =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const h = yield* fixture();
        yield* h.target.setBudget({ cpus: 4, memoryBytes: 16 * 1024 ** 3 });
        const intent = { ...h.create("one"), cpus: 8 };
        const refusal = yield* Effect.result(h.run(intent));
        expect(refusal).toMatchObject({ _tag: "Failure", failure: { reason: "over-budget" } });
        expect(yield* Effect.result(h.run(intent))).toEqual(refusal);

        const bucket = yield* openWorkspaceTarget.pipe(Effect.provide(h.storeContext));
        const stored = yield* bucket.get;
        if (!stored) throw new Error("Expected the recorded create refusal.");
        const requests = stored.requests.map((row) =>
          row.intent.requestId === intent.requestId
            ? { ...row, result: { ...row.result, failure: undefined } }
            : row,
        );
        yield* Effect.promise(() =>
          writeFile(bucket.path, JSON.stringify({ version: 1, data: { ...stored, requests } })),
        );

        const selection = {
          origin: h.origin,
          scope: h.scope,
          workspaceId: intent.workspaceId,
          requestId: intent.requestId,
        };
        for (const result of [
          yield* Effect.result(h.run(intent)),
          yield* Effect.result(h.target.status(selection)),
        ]) {
          expect(result).toMatchObject({
            _tag: "Failure",
            failure: { _tag: "StateStoreError", reason: "decode" },
          });
        }
        expect([...h.checkouts]).toEqual([]);
      }),
    ),
  ));

test.each(["different-digest", "unknown-field", "replay-directory"] as const)(
  "target state refuses a malformed persisted %s rather than treating it as absent",
  (variant) =>
    check(
      Effect.gen(function* () {
        const commit = "b".repeat(40);
        const h = yield* fixture({ missingCommit: commit });
        const create = h.create("one");
        if (variant === "replay-directory") {
          const created = yield* h.run(create);
          expect(yield* h.run(create)).toEqual(created);
        } else {
          expect(yield* Effect.result(h.run({ ...create, commit }))).toMatchObject({
            _tag: "Failure",
            failure: { reason: "commit-missing" },
          });
        }
        const bucket = yield* openWorkspaceTarget.pipe(Effect.provide(h.storeContext));
        const valid = yield* bucket.get;
        const row = valid?.requests[0];
        if (!valid || row?.result.state !== "settled")
          throw new Error("Expected a persisted settled create.");
        const result = row.result;
        const { workspace } = result.receipt;
        const corruptedRow = (() => {
          switch (variant) {
            case "different-digest":
              return { ...row, digest: "b".repeat(64) };
            case "unknown-field":
              return { ...row, malformed: true };
            case "replay-directory":
              if (!workspace) throw new Error("Expected a workspace in the settled create receipt.");
              return {
                ...row,
                result: {
                  ...result,
                  receipt: { ...result.receipt, workspace: { ...workspace, directory: "/host/private" } },
                },
              };
          }
        })();
        yield* Effect.promise(() =>
          writeFile(
            bucket.path,
            JSON.stringify({ version: 1, data: { ...valid, requests: [corruptedRow] } }),
          ),
        );
        expect(yield* Effect.result(bucket.get)).toMatchObject({
          _tag: "Failure",
          failure: { _tag: "StateStoreError", reason: "decode" },
        });
        expect(
          yield* Effect.result(workspaceInstallationId.pipe(Effect.provide(h.storeContext))),
        ).toMatchObject({ _tag: "Failure", failure: { _tag: "StateStoreError", reason: "decode" } });
      }),
    ),
);
