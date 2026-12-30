import { expect, test } from "bun:test";
import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { StateStoreError } from "@lando/sdk/errors";
import { Deferred, Effect, Fiber } from "effect";
import { TestClock } from "effect/testing";
import { fixture } from "./target-fixture.ts";

const check = <E>(body: Effect.Effect<void, E, import("effect").Scope.Scope>) =>
  Effect.runPromise(Effect.scoped(body));

test("admits fractional CPU claims exactly at the budget, without an overcommitted warning", () =>
  check(
    Effect.gen(function* () {
      const h = yield* fixture();
      const memoryBytes = 256 * 1024 ** 2;
      yield* h.target.setBudget({ cpus: 0.3, memoryBytes: 3 * memoryBytes });
      yield* h.run({ ...h.create("one"), cpus: 0.1, memoryBytes });
      const admitted = yield* h.run({ ...h.create("two"), cpus: 0.2, memoryBytes });
      expect(admitted.workspace?.claim?.cpus).toBe(0.2);
      const quote = yield* h.target.quote({
        origin: h.origin,
        intent: { ...h.create("three"), cpus: 0.001, memoryBytes },
      });
      expect(quote.candidates).toMatchObject([
        { verdict: "refused", reason: "over-budget", claimed: { cpus: 0.3 } },
      ]);
      const stopped = yield* h.run({
        scope: h.scope,
        machine: h.machine,
        workspaceId: "one",
        name: "one",
        method: "stop",
        requestId: "stop-one",
        generation: 1,
      });
      expect(stopped.warnings).toBeUndefined();
    }),
  ));

test("persists only a redacted receipt and replays activation even after an out-of-band stop", () =>
  check(
    Effect.gen(function* () {
      const h = yield* fixture();
      const request = h.create("one");
      const first = yield* h.run(request);
      h.running.delete(request.workspaceId);
      expect(yield* h.run(request)).toEqual(first);
      expect(h.running.has(request.workspaceId)).toBe(false);
      expect(first.workspace?.routes).toBeUndefined();
      const path = join(h.root, "workspaces", "target.json");
      const bytes = yield* Effect.promise(() => readFile(path, "utf8"));
      expect(bytes).not.toContain("unseen");
      expect(bytes).not.toContain("user:token");
      const mode = yield* Effect.promise(() => stat(path));
      if (process.platform !== "win32") expect(mode.mode & 0o777).toBe(0o600);
    }),
  ));

test("does not double-spend sampled memory while another workspace is starting", () =>
  check(
    Effect.gen(function* () {
      const entered = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const h = yield* fixture({
        availableMemoryBytes: 6 * 1024 ** 3,
        before: ({ entry, workspace }) =>
          entry.step === "activate" && workspace.id === "one"
            ? Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(release)))
            : Effect.void,
      });
      const original = h.create("one");
      const first = yield* Effect.forkScoped(h.run(original));
      yield* Deferred.await(entered);
      const replay = yield* Effect.result(h.run(original));
      expect(replay).toMatchObject({ _tag: "Failure", failure: { reason: "in-progress" } });
      const other = yield* Effect.result(h.run(h.create("two")));
      expect(other).toMatchObject({ _tag: "Failure", failure: { reason: "host-pressure" } });
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(first);
      expect([...h.running]).toEqual(["one"]);
    }),
  ));

test("resumes from durable evidence after interruption following the worktree side effect", () =>
  check(
    Effect.gen(function* () {
      const entered = yield* Deferred.make<void>();
      const h = yield* fixture({
        after: ({ entry }) =>
          entry.step === "worktree"
            ? Deferred.succeed(entered, undefined).pipe(Effect.andThen(Effect.never))
            : Effect.void,
      });
      const intent = h.create("one");
      const first = yield* Effect.forkScoped(h.run(intent));
      yield* Deferred.await(entered);
      yield* Fiber.interrupt(first);
      const pending = yield* h.target.status({
        origin: h.origin,
        scope: h.scope,
        workspaceId: "one",
        requestId: intent.requestId,
      });
      expect(pending.pending).toMatchObject({ delivery: "unfinished", completed: [] });
      const finished = yield* h.run(intent);
      expect(finished.workspace).toMatchObject({ state: "running", generation: 1 });
      expect([...h.worktrees]).toEqual(["one"]);
    }),
  ));

test("uses shared live markers and returns busy to stop while a fetch is active", () =>
  check(
    Effect.gen(function* () {
      const entered = yield* Deferred.make<void>();
      const h = yield* fixture();
      yield* h.run(h.create("one"));
      const scope = { scope: h.scope, origin: h.origin, workspaceId: "one" };
      const fetch = yield* Effect.forkScoped(
        h.target.withUse({ ...scope, kind: "fetch" }, () =>
          Deferred.succeed(entered, undefined).pipe(Effect.andThen(Effect.never)),
        ),
      );
      yield* Deferred.await(entered);
      const failure = yield* Effect.result(
        h.run({
          scope: h.scope,
          machine: h.machine,
          workspaceId: "one",
          name: "one",
          method: "stop",
          requestId: "stop-one",
          generation: 1,
        }),
      );
      expect(failure).toMatchObject({ _tag: "Failure", failure: { reason: "busy", uses: { fetch: 1 } } });
      yield* Fiber.interrupt(fetch);
      expect((yield* h.target.status(scope)).workspace?.uses).toEqual({});
    }),
  ));

test("fails before writing a request if the exact-root owner is unavailable", () =>
  check(
    Effect.gen(function* () {
      const h = yield* fixture({ missing: true });
      const file = join(h.root, "workspaces", "target.json");
      const before = yield* Effect.promise(() => readFile(file, "utf8"));
      expect(yield* Effect.result(h.run(h.create("one")))).toMatchObject({
        _tag: "Failure",
        failure: {
          _tag: "WorkspaceUnavailableError",
          reason: "prerequisite-missing",
          context: { receipt: { requestId: "create-one", workspaceId: "one", delivery: "undelivered" } },
        },
      });
      expect(yield* Effect.promise(() => readFile(file, "utf8"))).toEqual(before);
    }),
  ));

test("expiry is read-only at status and a subsequent mutation performs the journaled stop", () =>
  check(
    Effect.gen(function* () {
      const h = yield* fixture();
      yield* h.run({ ...h.create("one"), ttlMs: 10_000 });
      yield* TestClock.adjust("11 seconds");
      const selection = { origin: h.origin, scope: h.scope, workspaceId: "one" };
      expect((yield* h.target.status(selection)).workspace).toMatchObject({
        expired: true,
        state: "running",
        generation: 1,
      });
      expect([...h.running]).toEqual(["one"]);
      yield* h.run(h.create("two"));
      expect((yield* h.target.status(selection)).workspace).toMatchObject({
        expired: false,
        state: "stopped",
        generation: 1,
      });
      expect([...h.running]).toEqual(["two"]);
    }).pipe(Effect.provide(TestClock.layer())),
  ));

test("a new stop advances the fence and blocks a late start based on the previous generation", () =>
  check(
    Effect.gen(function* () {
      const h = yield* fixture();
      yield* h.run(h.create("one"));
      const base = { scope: h.scope, machine: h.machine, workspaceId: "one", name: "one", generation: 1 };
      yield* h.run({ ...base, method: "stop", requestId: "stop" });
      const late = yield* Effect.result(h.run({ ...base, method: "start", requestId: "late-start" }));
      expect(late).toMatchObject({ _tag: "Failure", failure: { reason: "stale" } });
      expect([...h.running]).toEqual([]);
    }),
  ));

test("status never proposes resuming a superseded unfinished checkpoint", () =>
  check(
    Effect.gen(function* () {
      const entered = yield* Deferred.make<void>();
      const h = yield* fixture({
        after: ({ entry }) =>
          entry.step === "worktree"
            ? Deferred.succeed(entered, undefined).pipe(Effect.andThen(Effect.never))
            : Effect.void,
      });
      const create = h.create("one");
      const first = yield* Effect.forkScoped(h.run(create));
      yield* Deferred.await(entered);
      yield* Fiber.interrupt(first);
      yield* h.run({
        method: "stop",
        requestId: "supersede",
        workspaceId: create.workspaceId,
        name: create.name,
        scope: create.scope,
        machine: create.machine,
        generation: 1,
      });
      const status = yield* h.target.status({
        origin: h.origin,
        scope: h.scope,
        workspaceId: create.workspaceId,
        requestId: create.requestId,
      });
      expect(status).toMatchObject({ pending: { outcome: "stale", delivery: "settled" }, next: [] });
      expect(yield* Effect.result(h.run(create))).toMatchObject({
        _tag: "Failure",
        failure: { reason: "stale" },
      });
    }),
  ));

test("reconciles an orphaned in-flight marker without repeating the completed external worktree step", () =>
  check(
    Effect.gen(function* () {
      const h = yield* fixture({
        after: ({ entry }) =>
          entry.step === "worktree"
            ? Effect.fail(
                new StateStoreError({ reason: "io", operation: "mutate", remediation: "Retry later." }),
              )
            : Effect.void,
      });
      const create = h.create("one");
      expect(yield* Effect.result(h.run(create))).toMatchObject({
        _tag: "Failure",
        failure: { _tag: "StateStoreError" },
      });
      const status = yield* h.target.status({
        origin: h.origin,
        scope: h.scope,
        workspaceId: create.workspaceId,
        requestId: create.requestId,
      });
      expect(status.workspace).toMatchObject({ state: "creating", generation: 1 });
      expect((yield* h.run(create)).workspace).toMatchObject({ state: "running", generation: 1 });
      expect([...h.worktrees]).toEqual(["one"]);
    }),
  ));
