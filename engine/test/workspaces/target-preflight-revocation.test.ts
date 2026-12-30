import { expect, test } from "bun:test";
import {
  WorkspaceNotStartedError,
  WorkspaceUnavailableError,
  WorkspaceUncertainError,
} from "@lando/sdk/errors";
import { Effect } from "effect";
import { intentDigest } from "../../src/workspaces/intent.ts";
import { makeWorkspaceTarget } from "../../src/workspaces/target.ts";
import { fixture } from "./target-fixture.ts";

test.each([
  { failure: "approval required", offerState: "active", held: true },
  { failure: "approval required", offerState: "revoked", held: true },
  { failure: "approval unavailable", offerState: "active", held: true },
  { failure: "approval unavailable", offerState: "revoked", held: true },
  { failure: "approval unavailable", offerState: "revoked", held: false },
  { failure: "preflight sample unavailable", offerState: "revoked", held: true },
  { failure: "locked sample unavailable", offerState: "revoked", held: true },
] as const)(
  "start recovery after $failure with a $offerState offer (held: $held)",
  ({ failure, offerState, held }) =>
    Effect.gen(function* () {
      const h = yield* fixture({
        after: ({ entry, intent }) =>
          entry.step === "activate" && intent.method === "start"
            ? Effect.fail(
                new WorkspaceUncertainError({
                  reason: "outcome-unknown",
                  message: "Lost activation acknowledgement.",
                  remediation: "Inspect the workspace.",
                }),
              )
            : Effect.void,
      });
      const offer = { label: "project", generation: "first" };
      const scope = { installationId: "peer", projectId: "clone", offer };
      const origin = { origin: "ssh", installationId: scope.installationId } as const;
      const create = { ...h.create("one"), scope };
      const { name, machine, workspaceId } = create;
      const subject = { name, machine, scope, workspaceId };
      yield* h.target.publishOffer({
        ...offer,
        repository: h.repository,
        maxWorkspaces: 1,
        maxTransferBytes: create.maxTransferBytes,
        requireWorkspaceTrust: false,
        allow: [],
      });
      yield* h.run(create, origin);
      yield* h.run({ ...subject, method: "stop", requestId: "stop-one", generation: 1 }, origin);
      const intent = { ...subject, method: "start", requestId: "start-one", generation: 2 } as const;
      expect(yield* Effect.flip(h.run(intent, origin))).toMatchObject({
        _tag: "WorkspaceUncertainError",
        context: { receipt: { delivery: "unfinished", workspace: { state: "partial", claim: { cpus: 2 } } } },
      });
      const unexpected = () => Effect.die(new Error("Approval must finish before resuming any work."));
      const unavailable = new WorkspaceUnavailableError({
        reason: "prerequisite-missing",
        message: "A workspace prerequisite is missing.",
        remediation: "Restore the missing capability.",
      });
      let samples = 0;
      const target = yield* makeWorkspaceTarget({
        sampleHeadroom: Effect.gen(function* () {
          samples += 1;
          if (failure === "preflight sample unavailable") {
            yield* h.target.revokeOffer(offer.label);
            return yield* unavailable;
          }
          if (failure === "locked sample unavailable" && samples === 2) return yield* unavailable;
          return { detectedCpus: 8, detectedMemoryBytes: 32 * 1024 ** 3 };
        }),
        lifecycle: {
          observe: () =>
            Effect.succeed(held ? { runtime: "running" } : { runtime: "stopped", drained: true }),
          authorizeStart: () =>
            Effect.gen(function* () {
              if (offerState === "revoked") yield* h.target.revokeOffer(offer.label);
              if (failure === "locked sample unavailable") return;
              if (failure !== "approval required") return yield* unavailable;
              return yield* new WorkspaceNotStartedError({
                reason: "approval-required",
                message: "Workspace approval was not available.",
                remediation: "Review the approval on the hosting installation.",
              });
            }),
          perform: unexpected,
          evidence: unexpected,
          resolveMaintenanceStop: unexpected,
          authorizeUse: unexpected,
          guardRemoval: unexpected,
        },
      }).pipe(Effect.provide(h.storeContext));

      const refusal = yield* Effect.flip(
        target.mutate({ origin, intent, digest: intentDigest(intent), resume: true }),
      );

      expect(refusal).toMatchObject({
        _tag: failure === "approval required" ? "WorkspaceNotStartedError" : "WorkspaceUnavailableError",
        reason: failure === "approval required" ? "approval-required" : "prerequisite-missing",
        context: { receipt: { requestId: intent.requestId, delivery: "unfinished", completed: [] } },
      });
      if (refusal._tag !== "WorkspaceNotStartedError" && refusal._tag !== "WorkspaceUnavailableError")
        return yield* refusal;
      const actions = refusal.context?.receipt.next.map(({ kind, id }) => `${kind}:${id}`).sort();
      expect(actions).toEqual([
        "inspect:apps:workspace:status",
        ...(offerState === "active" ? ["resume:apps:workspace:start", "supersede:apps:workspace:start"] : []),
        ...(held ? ["supersede:apps:workspace:stop"] : []),
      ]);
    }).pipe(Effect.scoped, Effect.runPromise),
);
