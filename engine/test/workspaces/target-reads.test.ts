import { expect, test } from "bun:test";
import { mkdir, readFile, readdir, stat, unlink } from "node:fs/promises";
import { join } from "node:path";
import { sha256Hex } from "@lando/sdk/digest";
import { ADVISORY_LOCK_SUFFIX } from "@lando/state-store/lock";
import { Deferred, Effect, Fiber } from "effect";
import { commit, fixture } from "./target-fixture.ts";

test.each([
  { method: "create", revoke: "before", next: ["inspect"] },
  { method: "start", revoke: "before", next: ["inspect"] },
  { method: "start", revoke: "during runtime", next: ["inspect"] },
  { method: "start", revoke: "during HEAD", next: ["inspect"] },
  { method: "stop", revoke: "before", next: [] },
  { method: "remove", revoke: "before", next: [] },
] as const)(
  "status for an unknown $method when the offer is revoked $revoke observation",
  ({ method, revoke, next }) =>
    Effect.gen(function* () {
      let interleave: Effect.Effect<void> | undefined;
      const offer = { label: "project", generation: "first" };
      const scope = { installationId: "peer", projectId: "clone", offer };
      const origin = { origin: "ssh", installationId: scope.installationId } as const;
      const h = yield* fixture({
        observe: () =>
          revoke === "during runtime"
            ? interleave?.pipe(Effect.as({ runtime: "stopped", drained: true } as const))
            : undefined,
        head: () =>
          (revoke === "during HEAD" ? (interleave ?? Effect.void) : Effect.void).pipe(Effect.as(commit)),
      });
      const create = { ...h.create("one"), scope };
      yield* h.target.publishOffer({
        ...offer,
        repository: h.repository,
        maxWorkspaces: 2,
        maxTransferBytes: create.maxTransferBytes,
        requireWorkspaceTrust: false,
        allow: [],
      });
      const { name, machine, workspaceId } = create;
      if (method === "create") {
        yield* h.run({ ...h.create("keeper"), scope }, origin);
      } else {
        yield* h.run(create, origin);
        yield* h.run(
          { method: "stop", requestId: "stop", generation: 1, name, machine, workspaceId, scope },
          origin,
        );
      }
      const revocation = h.target.revokeOffer(offer.label).pipe(Effect.orDie, Effect.asVoid);
      if (revoke === "before") yield* revocation;
      else interleave = revocation;
      const requestId = "unanswered";

      const status = yield* h.target.status({ origin, scope, workspaceId, requestId, method });

      expect(status.pending).toEqual({ requestId, method, delivery: "unknown" });
      expect(status.next.map(({ kind }) => kind)).toEqual([...next]);
    }).pipe(Effect.scoped, Effect.runPromise),
);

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
