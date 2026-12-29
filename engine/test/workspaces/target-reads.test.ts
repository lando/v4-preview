import { expect, test } from "bun:test";
import { mkdir, readFile, readdir, stat, unlink } from "node:fs/promises";
import { join } from "node:path";
import { sha256Hex } from "@lando/sdk/digest";
import { ADVISORY_LOCK_SUFFIX } from "@lando/state-store/lock";
import { Deferred, Effect, Fiber } from "effect";
import { commit, fixture } from "./target-fixture.ts";

test("status denies a Windows device name rather than returning unknown delivery", () =>
  Effect.gen(function* () {
    const h = yield* fixture();
    const selection = { origin: h.origin, scope: h.scope, requestId: "retry", method: "create" } as const;
    const result = yield* Effect.result(h.target.status({ ...selection, workspaceId: "CoN" }));

    expect(result).toMatchObject({
      _tag: "Failure",
      failure: { _tag: "WorkspaceMachineError", reason: "denied", denial: "unknown-workspace" },
    });
  }).pipe(Effect.scoped, Effect.runPromise));

test.each(["absent", "unsafe"] as const)(
  "status omits HEAD without writing when the repository sentinel is %s",
  (condition) =>
    Effect.gen(function* () {
      const h = yield* fixture();
      const create = h.create("one");
      yield* h.run(create);
      const locks = join(h.root, "operation-locks");
      const sentinel = join(locks, `repo-${sha256Hex(h.repository.commonDir)}${ADVISORY_LOCK_SUFFIX}`);
      yield* Effect.promise(async () => {
        await unlink(sentinel);
        if (condition === "unsafe") await mkdir(sentinel);
      });
      const snapshot = Effect.promise(async () => {
        const { ino, mode, mtimeMs, ctimeMs } = await stat(condition === "unsafe" ? sentinel : locks);
        return {
          directory: { ino, mode, mtimeMs, ctimeMs },
          sentinels: (await readdir(locks, { recursive: true })).sort(),
          target: await readFile(join(h.root, "workspaces", "target.json"), "utf8"),
        };
      });
      const before = yield* snapshot;
      const status = yield* h.target.status({
        origin: h.origin,
        scope: create.scope,
        workspaceId: create.workspaceId,
      });
      expect(status.workspace).toMatchObject({ generation: 1, state: "running" });
      expect(status.workspace?.headCommit).toBeUndefined();
      expect(yield* snapshot).toEqual(before);
    }).pipe(Effect.scoped, Effect.runPromise),
);

test("status reports a repository writer and its sibling without waiting for optional HEAD", () =>
  Effect.gen(function* () {
    const entered = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    const h = yield* fixture({
      before: ({ workspace, entry }) =>
        workspace.id === "writer" && entry.step === "clear-staging"
          ? Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(release)))
          : Effect.void,
    });
    const sibling = h.create("sibling");
    const writer = h.create("writer");
    const status = (intent: typeof writer) =>
      h.target.status({
        origin: h.origin,
        scope: h.scope,
        workspaceId: intent.workspaceId,
        requestId: intent.requestId,
      });
    yield* h.run(sibling);
    expect((yield* status(sibling)).workspace?.headCommit).toBe(commit);
    const creating = yield* Effect.forkScoped(h.run(writer));
    yield* Effect.gen(function* () {
      yield* Deferred.await(entered);
      const pending = yield* status(writer).pipe(Effect.timeout("1 second"));
      const running = yield* status(sibling).pipe(Effect.timeout("1 second"));
      expect(pending).toMatchObject({
        workspace: { state: "creating", generation: 1 },
        pending: { requestId: writer.requestId, delivery: "unfinished", completed: ["worktree"] },
      });
      expect(running.workspace).toMatchObject({ state: "running", generation: 1 });
      expect(pending.workspace?.headCommit).toBeUndefined();
      expect(running.workspace?.headCommit).toBeUndefined();
    }).pipe(Effect.ensuring(Deferred.succeed(release, undefined)));
    yield* Fiber.join(creating);
    expect((yield* status(writer)).workspace?.headCommit).toBe(commit);
  }).pipe(Effect.scoped, Effect.runPromise));
