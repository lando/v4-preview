import { expect, test } from "bun:test";
import { StateStoreError, WorkspaceUncertainError } from "@lando/sdk/errors";
import { Deferred, Effect } from "effect";
import { intentDigest } from "../../src/workspaces/intent.ts";
import { makeWorkspaceTarget } from "../../src/workspaces/target.ts";
import { commit, fixture } from "./target-fixture.ts";

const offer = { label: "project", generation: "first" };
const scope = { installationId: "peer", projectId: "clone", offer };
const origin = { origin: "ssh", installationId: scope.installationId } as const;

const publish = (h: Effect.Success<ReturnType<typeof fixture>>) =>
  h.target.publishOffer({
    ...offer,
    repository: h.repository,
    maxWorkspaces: 1,
    maxTransferBytes: 1024,
    requireWorkspaceTrust: false,
    allow: [],
  });

test.each(["active", "revoked"] as const)(
  "unknown checkout evidence reports the recovery that a %s offer still allows",
  (offerState) =>
    Effect.gen(function* () {
      const oid = "b".repeat(40);
      const h = yield* fixture({
        missingCommit: oid,
        before: ({ entry }) =>
          entry.step === "checkout"
            ? Effect.fail(
                new StateStoreError({
                  reason: "io",
                  operation: "mutate",
                  remediation: "Resume the request.",
                }),
              )
            : Effect.void,
      });
      yield* publish(h);
      const intent = { ...h.create("one"), scope, commit: oid, noTransfer: false };
      const dispatch = { origin, intent, digest: intentDigest(intent) };
      const interrupted = h.target.mutate({
        ...dispatch,
        receive: () => Effect.succeed({ bytes: 1, sha256: "c".repeat(64) }),
      });
      expect(yield* Effect.flip(interrupted)).toMatchObject({ _tag: "StateStoreError" });
      const unexpected = () => Effect.die(new Error("An unproven checkout must stop recovery."));
      const target = yield* makeWorkspaceTarget({
        sampleHeadroom: Effect.succeed({ detectedCpus: 8, detectedMemoryBytes: 32 * 1024 ** 3 }),
        lifecycle: {
          observe: () => Effect.succeed({ runtime: "unknown" }),
          perform: unexpected,
          evidence: () =>
            Effect.gen(function* () {
              if (offerState === "revoked") yield* h.target.revokeOffer(offer.label);
              return { outcome: "unknown" } as const;
            }),
          authorizeStart: unexpected,
          authorizeUse: unexpected,
          resolveMaintenanceStop: unexpected,
          guardRemoval: unexpected,
        },
        git: {
          repository: unexpected,
          probeSource: unexpected,
          quarantine: unexpected,
          head: unexpected,
        },
      }).pipe(Effect.provide(h.storeContext));

      const failure = yield* Effect.flip(target.mutate({ ...dispatch, resume: true }));

      expect(failure).toMatchObject({
        _tag: "WorkspaceUncertainError",
        reason: "outcome-unknown",
        context: {
          receipt: {
            delivery: "unfinished",
            completed: [],
            workspace: { state: "partial", claim: { cpus: 2 } },
          },
        },
      });
      if (failure._tag !== "WorkspaceUncertainError") return yield* failure;
      expect(failure.context?.receipt.next.map(({ kind, id }) => `${kind}:${id}`).sort()).toEqual(
        offerState === "active"
          ? ["inspect:apps:workspace:status", "resume:apps:workspace:create", "supersede:apps:workspace:stop"]
          : ["inspect:apps:workspace:status", "supersede:apps:workspace:stop"],
      );
    }).pipe(Effect.scoped, Effect.runPromise),
);

test.each([
  { journal: "in-flight", offerState: "active", reason: "in-progress" },
  { journal: "in-flight", offerState: "revoked", reason: "in-progress" },
  { journal: "checkpoint", offerState: "revoked", reason: "busy" },
] as const)(
  "a contended retry of a create with an $journal journal reports the recovery that a $offerState offer still allows",
  ({ journal, offerState, reason }) =>
    Effect.gen(function* () {
      const owning = yield* Deferred.make<void>();
      const hold = Deferred.succeed(owning, undefined).pipe(Effect.andThen(Effect.never));
      let checkpointed = false;
      let revoke: Effect.Effect<void, StateStoreError> | undefined;
      const h = yield* fixture({
        before: ({ entry, workspace }) => {
          if (workspace.id !== "one" || entry.step !== "activate") return Effect.void;
          return journal === "in-flight"
            ? hold
            : Effect.fail(
                new WorkspaceUncertainError({
                  reason: "outcome-unknown",
                  message: "Lost activation acknowledgement.",
                  remediation: "Inspect the workspace.",
                }),
              );
        },
        observe: ({ id }) =>
          id === "one" && checkpointed
            ? hold
            : id === "sibling" && revoke
              ? revoke.pipe(Effect.as({ runtime: "running" } as const))
              : undefined,
      });
      yield* publish(h);
      yield* h.run(h.create("sibling"));
      const intent = { ...h.create("one"), scope, maxTransferBytes: 1024 };
      if (journal === "checkpoint") {
        yield* Effect.flip(h.run(intent, origin));
        checkpointed = true;
      }
      yield* Effect.forkScoped(h.run(intent, origin));
      yield* Deferred.await(owning);
      if (offerState === "revoked")
        revoke = h.target.revokeOffer(offer.label).pipe(Effect.orDie, Effect.asVoid);

      const failure = yield* Effect.flip(h.run(intent, origin));

      expect(failure).toMatchObject({
        _tag: "WorkspaceAdmissionError",
        reason,
        context: { receipt: { requestId: intent.requestId, delivery: "unfinished" } },
      });
      if (failure._tag !== "WorkspaceAdmissionError") return yield* failure;
      expect(failure.context?.receipt.workspace).toBeUndefined();
      expect(failure.context?.receipt.next.map(({ kind }) => kind)).toEqual(
        offerState === "active" ? ["inspect", "resume"] : ["inspect"],
      );
    }).pipe(Effect.scoped, Effect.runPromise),
);

test.each([
  {
    during: "runtime",
    change: "nothing",
    next: [
      "inspect:apps:workspace:status",
      "resume:apps:workspace:create",
      "supersede:apps:workspace:start",
      "supersede:apps:workspace:stop",
    ],
  },
  {
    during: "HEAD",
    change: "nothing",
    next: [
      "inspect:apps:workspace:status",
      "resume:apps:workspace:create",
      "supersede:apps:workspace:start",
      "supersede:apps:workspace:stop",
    ],
  },
  {
    during: "runtime",
    change: "revocation",
    next: ["inspect:apps:workspace:status", "supersede:apps:workspace:stop"],
  },
  {
    during: "HEAD",
    change: "revocation",
    next: ["inspect:apps:workspace:status", "supersede:apps:workspace:stop"],
  },
  { during: "runtime", change: "revocation and removal", next: ["inspect:apps:workspace:status"] },
  {
    during: "runtime",
    change: "claim release by a sibling sweep",
    next: ["inspect:apps:workspace:status", "resume:apps:workspace:create", "supersede:apps:workspace:start"],
  },
] as const)(
  "status offers only current recovery for a pending create after $change during $during observation",
  ({ during, change, next }) =>
    Effect.gen(function* () {
      let concurrent: Effect.Effect<void> | undefined;
      const interleave = Effect.suspend(() => {
        const effect = concurrent ?? Effect.void;
        concurrent = undefined;
        return effect;
      });
      const h = yield* fixture({
        after: ({ entry, workspace }) =>
          workspace.id === "one" && entry.step === "activate"
            ? Effect.fail(
                new WorkspaceUncertainError({
                  reason: "outcome-unknown",
                  message: "Lost activation acknowledgement.",
                  remediation: "Inspect the workspace.",
                }),
              )
            : Effect.void,
        observe: () =>
          during === "runtime" && concurrent
            ? interleave.pipe(Effect.as({ runtime: "running" } as const))
            : undefined,
        head: () => (during === "HEAD" ? interleave : Effect.void).pipe(Effect.as(commit)),
      });
      yield* publish(h);
      const intent = { ...h.create("one"), scope, maxTransferBytes: 1024 };
      const { workspaceId, name, machine, requestId } = intent;
      const subject = { workspaceId, name, machine, scope };
      yield* Effect.flip(h.run(intent, origin));
      concurrent = Effect.gen(function* () {
        if (change === "nothing") return;
        if (change === "claim release by a sibling sweep") {
          h.running.delete(workspaceId);
          yield* h.run(h.create("sibling"));
          const swept = yield* h.target.status({ origin, scope, workspaceId });
          expect(swept.workspace).toMatchObject({ generation: 1, state: "partial" });
          expect(swept.workspace?.claim).toBeUndefined();
          return;
        }
        yield* h.target.revokeOffer(offer.label);
        if (change === "revocation") return;
        yield* h.run({ ...subject, method: "stop", requestId: "stop-one", generation: 1 }, origin);
        yield* h.run({ ...subject, method: "remove", requestId: "remove-one", generation: 2 }, origin);
      }).pipe(Effect.orDie);

      const status = yield* h.target.status({ origin, scope, workspaceId, requestId });

      expect(concurrent).toBeUndefined();
      expect(status).toMatchObject({
        workspace: { generation: 1, state: "partial", claim: { cpus: 2 }, pending: { requestId } },
        pending: { requestId, delivery: "unfinished", completed: ["checkout"] },
      });
      expect(status.next.map(({ kind, id }) => `${kind}:${id}`).sort()).toEqual([...next].sort());
    }).pipe(Effect.scoped, Effect.runPromise),
);
