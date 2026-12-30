import { expect, test } from "bun:test";
import { sha256Hex } from "@lando/sdk/digest";
import { StateStoreError, WorkspaceNotStartedError } from "@lando/sdk/errors";
import { StateStore } from "@lando/sdk/services";
import { Clock, Deferred, Effect, Fiber } from "effect";
import { TestClock } from "effect/testing";
import { makeWorkspaceTarget } from "../../src/workspaces/target.ts";
import { fixture } from "./target-fixture.ts";

type Fixture = Effect.Success<ReturnType<typeof fixture>>;

const offered = Effect.fnUntraced(function* (h: Fixture, ttlMs?: number) {
  const offer = { label: "test-offer", generation: "first" };
  yield* h.target.publishOffer({
    ...offer,
    repository: h.repository,
    maxWorkspaces: 2,
    maxTransferBytes: 32 * 1024 ** 2,
    requireWorkspaceTrust: false,
    allow: ["preview"],
  });
  const scope = { installationId: "client-1", projectId: "clone-1", offer };
  const origin = { origin: "ssh", installationId: scope.installationId } as const;
  const create = { ...h.create("one"), scope, ...(ttlMs === undefined ? {} : { ttlMs }) };
  yield* h.run(create, origin);
  return { offer, create, selection: { origin, scope, workspaceId: create.workspaceId } };
});

const repositoryKey = (h: Fixture) => `repo-${sha256Hex(h.repository.commonDir)}`;

const repositoryWriter = Effect.fnUntraced(function* (h: Fixture) {
  const entered = yield* Deferred.make<void>();
  const release = yield* Deferred.make<void>();
  const store = yield* StateStore.pipe(Effect.provide(h.storeContext));
  const writer = yield* Effect.forkScoped(
    store.withLock(
      repositoryKey(h),
      Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(release))),
      { mode: "exclusive", timeoutMs: 0 },
    ),
  );
  yield* Deferred.await(entered);
  return Deferred.succeed(release, undefined).pipe(Effect.andThen(Fiber.join(writer)));
});

test("revoking an SSH offer ends live exec but lets fetch finish before stop", () =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const h = yield* fixture();
        const { offer, create, selection } = yield* offered(h);
        const { origin, scope } = selection;
        const stop = h.run(
          {
            scope,
            machine: create.machine,
            workspaceId: create.workspaceId,
            name: create.name,
            method: "stop",
            requestId: "stop-one",
            generation: 1,
          },
          origin,
        );

        const execEntered = yield* Deferred.make<void>();
        const execClosed = yield* Deferred.make<void>();
        const fetchEntered = yield* Deferred.make<void>();
        const fetchRelease = yield* Deferred.make<void>();
        const exec = yield* Effect.forkScoped(
          Effect.flip(
            h.target.withUse({ ...selection, kind: "exec" }, () =>
              Effect.gen(function* () {
                yield* Effect.addFinalizer(() => Deferred.succeed(execClosed, undefined).pipe(Effect.asVoid));
                yield* Deferred.succeed(execEntered, undefined);
                return yield* Effect.never;
              }),
            ),
          ),
        );
        const fetch = yield* Effect.forkScoped(
          h.target.withUse({ ...selection, kind: "fetch" }, () =>
            Deferred.succeed(fetchEntered, undefined).pipe(Effect.andThen(Deferred.await(fetchRelease))),
          ),
        );
        yield* Deferred.await(execEntered);
        yield* Deferred.await(fetchEntered);
        expect((yield* h.target.status(selection)).workspace?.uses).toEqual({ exec: 1, fetch: 1 });
        expect(yield* Effect.flip(stop)).toMatchObject({
          _tag: "WorkspaceAdmissionError",
          reason: "busy",
          uses: { exec: 1, fetch: 1 },
        });

        yield* h.target.revokeOffer(offer.label);
        yield* TestClock.adjust("5 seconds");
        expect(yield* Fiber.join(exec)).toMatchObject({ _tag: "WorkspaceUseEndedError", reason: "revoked" });
        expect(yield* Deferred.isDone(execClosed)).toBe(true);
        expect((yield* h.target.status(selection)).workspace?.uses).toEqual({ fetch: 1 });

        yield* Deferred.succeed(fetchRelease, undefined);
        yield* Fiber.join(fetch);
        expect((yield* h.target.status(selection)).workspace?.uses).toEqual({});
        expect((yield* stop).workspace).toMatchObject({ state: "stopped", generation: 2 });
      }),
    ).pipe(Effect.provide(TestClock.layer())),
  ));

test.each(["revoked", "expired"] as const)(
  "ends a live preview as %s even when its runtime probe stalls and the repository is locked",
  (reason) =>
    Effect.gen(function* () {
      const entered = yield* Deferred.make<void>();
      const reprobing = yield* Deferred.make<void>();
      let liveProbes = 0;
      let active = 0;
      const h = yield* fixture({
        observe: () =>
          Effect.gen(function* () {
            if (!(yield* Deferred.isDone(entered))) return { runtime: "running" } as const;
            expect(active).toBe(0);
            active += 1;
            liveProbes += 1;
            yield* Effect.addFinalizer(() =>
              Effect.sync(() => {
                active -= 1;
              }),
            );
            if (liveProbes === 2) yield* Deferred.succeed(reprobing, undefined);
            return yield* Effect.never;
          }),
      });
      const { offer, selection } = yield* offered(h, reason === "expired" ? 15_000 : undefined);
      const preview = yield* Effect.forkScoped(
        Effect.flip(
          h.target.withUse({ ...selection, kind: "preview" }, () =>
            Deferred.succeed(entered, undefined).pipe(Effect.andThen(Effect.never)),
          ),
        ),
      );
      yield* Deferred.await(entered);
      yield* repositoryWriter(h);
      yield* TestClock.adjust("10 seconds");
      yield* TestClock.withLive(Deferred.await(reprobing).pipe(Effect.timeout("1 second")));

      if (reason === "revoked") yield* h.target.revokeOffer(offer.label);
      yield* TestClock.adjust("5 seconds");
      const outcome = yield* TestClock.withLive(Fiber.join(preview).pipe(Effect.timeout("1 second")));
      expect(outcome).toMatchObject({ _tag: "WorkspaceUseEndedError", reason });
      expect(active).toBe(0);
    }).pipe(Effect.scoped, Effect.provide(TestClock.layer()), Effect.runPromise),
);

test.each(["direct", "inherited", "inspection", "predispatch"] as const)(
  "ends exec on denied %s approval recheck",
  (source) =>
    Effect.gen(function* () {
      const h = yield* fixture();
      const { selection } = yield* offered(h);
      const entered = yield* Deferred.make<void>();
      const closed = yield* Deferred.make<void>();
      const rearmed = yield* Deferred.make<void>();
      const store = yield* StateStore.pipe(Effect.provide(h.storeContext));
      const clock = yield* Clock.Clock;
      let contendedProbe: number | undefined;
      const root = source === "inherited" ? h.repository.root : "one";
      const grants = new Map([[root, "approved-digest"]]);
      let inspectionAllowed = true;
      const unexpected = () => Effect.die(new Error("Expected only workspace use checks."));
      const target = yield* makeWorkspaceTarget({
        lifecycle: {
          perform: unexpected,
          evidence: unexpected,
          resolveMaintenanceStop: unexpected,
          authorizeStart: unexpected,
          guardRemoval: unexpected,
          observe: () => Effect.succeed({ runtime: "running" }),
          authorizeUse: () =>
            Effect.gen(function* () {
              if (!inspectionAllowed)
                return yield* new WorkspaceNotStartedError({
                  reason: "approval-required",
                  message: "Workspace approval is required.",
                  remediation: "Review and approve the workspace.",
                });
              const digest = grants.get(root);
              if (source === "predispatch")
                yield* Effect.addFinalizer(() => Effect.sync(() => grants.delete(root)).pipe(Effect.asVoid));
              return { check: Effect.sync(() => digest !== undefined && grants.get(root) === digest) };
            }),
        },
      }).pipe(
        Effect.provideService(StateStore, {
          ...store,
          withLock: (key, body, options) =>
            store.withLock(key, body, options).pipe(
              Effect.tapError((error) =>
                key === repositoryKey(h) &&
                options?.mode === "shared" &&
                error instanceof StateStoreError &&
                error.reason === "lock" &&
                error.lockFailure === "timeout"
                  ? Effect.gen(function* () {
                      contendedProbe = yield* Effect.fiberId;
                    })
                  : Effect.void,
              ),
            ),
        }),
      );
      const exec = yield* Effect.forkScoped(
        Effect.flip(
          target.withUse({ ...selection, kind: "exec" }, () =>
            Effect.gen(function* () {
              yield* Effect.addFinalizer(() => Deferred.succeed(closed, undefined).pipe(Effect.asVoid));
              yield* Deferred.succeed(entered, undefined);
              return yield* Effect.never;
            }),
          ),
        ).pipe(
          Effect.provideService(Clock.Clock, {
            ...clock,
            sleep: (duration) =>
              Effect.gen(function* () {
                const wait = clock.sleep(duration);
                if ((yield* Effect.fiberId) !== contendedProbe) return yield* wait;
                // Register the actual next clock sleep before allowing the test to advance time.
                const sleeper = yield* Effect.forkChild(wait, { startImmediately: true });
                yield* Deferred.succeed(rearmed, undefined);
                yield* Fiber.join(sleeper);
              }),
          }),
        ),
      );
      if (source !== "predispatch") {
        yield* Deferred.await(entered);
        const release = yield* repositoryWriter(h);
        if (source === "inspection") inspectionAllowed = false;
        yield* TestClock.adjust("5 seconds");
        yield* TestClock.withLive(
          Effect.raceFirst(Deferred.await(rearmed), Fiber.join(exec).pipe(Effect.flatMap(Effect.fail))).pipe(
            Effect.timeout("1 second"),
          ),
        );
        expect(yield* Deferred.isDone(closed)).toBe(false);

        if (source === "inspection") yield* release;
        else if (source === "direct") grants.delete(root);
        else grants.set(root, "different-digest");
        yield* TestClock.adjust("5 seconds");
      }
      expect(yield* TestClock.withLive(Fiber.join(exec).pipe(Effect.timeout("1 second")))).toMatchObject({
        _tag: "WorkspaceUseEndedError",
        reason: "approval-revoked",
      });
      expect(yield* Deferred.isDone(entered)).toBe(source !== "predispatch");
      expect(yield* Deferred.isDone(closed)).toBe(source !== "predispatch");
      expect((yield* target.status(selection)).workspace?.uses).toEqual({});
    }).pipe(Effect.scoped, Effect.provide(TestClock.layer()), Effect.runPromise),
);
