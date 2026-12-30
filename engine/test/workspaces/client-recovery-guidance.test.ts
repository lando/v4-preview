import { expect, test } from "bun:test";
import { mkdir, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { annotateWorkspaceReceipt, failureOutcomeFromCause } from "@lando/sdk/command-result";
import {
  StateStoreError,
  WorkspaceAdmissionError,
  type WorkspaceMachineError,
  WorkspaceRemoveRefusedError,
  WorkspaceUncertainError,
} from "@lando/sdk/errors";
import { Cause, Effect, Exit } from "effect";
import type { WorkspaceIntent } from "../../src/workspaces/intent.ts";
import { ReplayedOwnerFailure, failWithOwnerReceipt } from "../../src/workspaces/owner-failure.ts";
import { recoveryActions } from "../../src/workspaces/receipts.ts";
import { builder, create, lost, offline, onDisk, settled, succeed } from "./client-fixture.ts";
import { fixture } from "./target-fixture.ts";

const targetPeer = (
  step: "activate" | "destroy" | "prune",
  failure:
    | WorkspaceUncertainError
    | WorkspaceRemoveRefusedError
    | WorkspaceAdmissionError = new WorkspaceUncertainError({
    reason: "timeout",
    message: "No confirmation.",
    remediation: "Check status.",
  }),
) =>
  Effect.gen(function* () {
    const host = yield* fixture({
      after: ({ entry }) => (entry.step === step ? Effect.fail(failure) : Effect.void),
    });
    yield* host.target.publishOffer({
      ...builder.offer,
      repository: host.repository,
      maxWorkspaces: 1,
      maxTransferBytes: create.maxTransferBytes,
      requireWorkspaceTrust: false,
      allow: [],
    });
    return {
      ...host,
      binding: { ...builder, installationId: host.machine.installationId },
      dispatch: (intent: WorkspaceIntent) =>
        host.run(intent, { origin: "ssh", installationId: intent.scope.installationId }),
    };
  });

const remote = { ...create, machine: builder.alias };

test(
  "an annotated terminal owner replay replaces stale removal recovery advice",
  onDisk(({ open }) =>
    Effect.gen(function* () {
      const client = yield* open();
      const { workspaceId } = yield* client.mutate(create, succeed);
      yield* client.mutate({ method: "stop", workspace: workspaceId }, succeed);
      const diagnostic = {
        _tag: "ProviderInternalError",
        reason: "provider-failed",
        message: "The owner recorded a removal failure.",
      } as const;
      const staleAdvice = "Resume the interrupted removal.";

      const result = yield* Effect.exit(
        client.mutate({ method: "remove", workspace: workspaceId }, (intent) => {
          const final = { ...settled(intent), completed: ["destroy"] };
          const earlier = {
            ...settled(intent),
            delivery: "unfinished" as const,
            next: recoveryActions(intent),
          };
          const replay = new ReplayedOwnerFailure({
            ...diagnostic,
            remediation: staleAdvice,
            context: { receipt: earlier },
          });
          return failWithOwnerReceipt(Cause.fail(replay), final);
        }),
      );

      if (Exit.isSuccess(result)) return yield* Effect.die("expected the replayed removal failure");
      const { error, workspaceReceipt } = failureOutcomeFromCause(result.cause);
      if (!(error instanceof ReplayedOwnerFailure) || !error.context || !workspaceReceipt)
        return yield* Effect.die(error);
      expect(error).toMatchObject(diagnostic);
      expect(error.context.receipt).toMatchObject({ delivery: "settled", completed: ["destroy"], next: [] });
      expect(error.context.receipt).toEqual(workspaceReceipt);
      expect(error.remediation).not.toBe(staleAdvice);
    }),
  ),
);

test.each(["inspect-only", "empty"] as const)(
  "stronger client delivery preserves an authoritative %s receipt",
  (actions) =>
    onDisk(({ open }) =>
      Effect.gen(function* () {
        const host = yield* targetPeer("activate");
        const client = yield* open();
        yield* client.bind(host.binding);
        const first = yield* Effect.exit(client.mutate(remote, host.dispatch));
        if (Exit.isSuccess(first)) return yield* Effect.die("expected a create checkpoint");
        const checkpoint = failureOutcomeFromCause(first.cause).workspaceReceipt;
        if (checkpoint?.delivery !== "unfinished") return yield* Effect.die(first.cause);
        yield* host.target.revokeOffer(builder.offer.label);
        const ledger = join(host.root, "workspaces", "target.json");
        yield* Effect.promise(async () => {
          await rename(ledger, `${ledger}.saved`);
          await mkdir(ledger);
        });
        const reopened = yield* open();
        const retry = { method: "create", requestId: checkpoint.requestId } as const;

        const failed = yield* Effect.exit(
          reopened.mutate(retry, (intent) =>
            host.dispatch(intent).pipe(
              Effect.catchCause((cause) => {
                const receipt = failureOutcomeFromCause(cause).workspaceReceipt;
                return Effect.failCause(
                  actions === "empty" && receipt
                    ? annotateWorkspaceReceipt(cause, { ...receipt, next: [] })
                    : cause,
                );
              }),
            ),
          ),
        );

        if (Exit.isSuccess(failed)) return yield* Effect.die("expected the target's ledger error");
        const outcome = failureOutcomeFromCause(failed.cause);
        expect(outcome.error).toBeInstanceOf(StateStoreError);
        expect(outcome.workspaceReceipt).toMatchObject({
          requestId: checkpoint.requestId,
          delivery: "unfinished",
          next: actions === "empty" ? [] : [{ kind: "inspect" }],
        });
        const unanswered = yield* Effect.flip(reopened.mutate(retry, lost));
        expect(unanswered).toMatchObject({
          context: { receipt: { delivery: "unfinished", next: [{ kind: "inspect" }, { kind: "resume" }] } },
        });
      }).pipe(Effect.scoped),
    )(),
);

test.each(["lost", "offline"] as const)(
  "%s removal retry explains the recovery prerequisites from the confirmed target checkpoint",
  (reply) =>
    onDisk(({ open }) =>
      Effect.gen(function* () {
        const host = yield* targetPeer("destroy");
        const client = yield* open();
        yield* client.bind(host.binding);
        const { workspaceId } = yield* client.mutate(remote, host.dispatch);
        yield* client.mutate({ method: "stop", workspace: workspaceId }, host.dispatch);
        const first = yield* Effect.flip(
          client.mutate({ method: "remove", workspace: workspaceId }, host.dispatch),
        );
        if (!(first instanceof WorkspaceUncertainError) || first.context?.receipt.delivery !== "unfinished")
          return yield* Effect.die(first);
        const checkpoint = first.context.receipt;
        const reopened = yield* open();

        const failed = yield* Effect.flip(
          reopened.mutate(
            { method: "remove", requestId: checkpoint.requestId },
            (): Effect.Effect<never, WorkspaceMachineError | WorkspaceUncertainError> =>
              reply === "lost" ? lost() : offline(),
          ),
        );

        expect(failed).toMatchObject({
          reason: reply === "lost" ? "response-lost" : "unreachable",
          context: { receipt: { delivery: "unfinished", next: [{ kind: "inspect" }, { kind: "resume" }] } },
        });
        expect(failed.remediation).toContain("workspace:status");
        expect(failed.remediation).toContain("same target");
        expect(failed.remediation).toContain("original removal request");
        expect(failed.remediation).not.toContain("--request");
        expect(failed.remediation.indexOf("workspace:status")).toBeLessThan(
          failed.remediation.indexOf("resume"),
        );
        if (reply === "lost")
          expect(failed.remediation).toContain("Do not run this request on another machine");
        else expect(failed.remediation).toContain("machine binding");
      }).pipe(Effect.scoped),
    )(),
);

test.each(["changed", "recreated", "busy", "in-progress"] as const)(
  "%s removal failure gives inspect-only guidance when the client cannot confirm remaining actions",
  (reason) =>
    onDisk(({ open, path }) =>
      Effect.gen(function* () {
        const refusal =
          reason === "changed" || reason === "recreated"
            ? new WorkspaceRemoveRefusedError({
                reason,
                message: "The checkout changed.",
                remediation: "Inspect the checkout.",
              })
            : new WorkspaceAdmissionError({
                reason,
                message: "Another operation holds the workspace.",
                remediation: "Wait for the operation.",
              });
        const host = yield* targetPeer("prune", refusal);
        const client = yield* open();
        yield* client.bind(host.binding);
        const { workspaceId } = yield* client.mutate(remote, host.dispatch);
        yield* client.mutate({ method: "stop", workspace: workspaceId }, host.dispatch);

        const failed = yield* Effect.exit(
          client.mutate({ method: "remove", workspace: workspaceId }, (intent) =>
            Effect.promise(async () => {
              await rm(`${path}.lck`, { force: true });
              await mkdir(`${path}.lck`);
            }).pipe(Effect.andThen(host.dispatch(intent))),
          ),
        );

        if (Exit.isSuccess(failed)) return yield* Effect.die("expected a guarded removal refusal");
        const outcome = failureOutcomeFromCause(failed.cause);
        const { error } = outcome;
        if (
          !(error instanceof WorkspaceRemoveRefusedError || error instanceof WorkspaceAdmissionError) ||
          !error.context
        )
          return yield* Effect.die(error);
        const { receipt } = error.context;
        expect(error._tag).toBe(refusal._tag);
        expect(error.reason).toBe(reason);
        if (error instanceof WorkspaceRemoveRefusedError) expect(error.message).toBe(refusal.message);
        expect(receipt).toMatchObject({ delivery: "unfinished", next: [{ kind: "inspect" }] });
        expect(outcome.workspaceReceipt).toEqual(receipt);
        expect(error.remediation).toContain("workspace:status");
        expect(error.remediation).not.toContain("--request");
        expect(error.remediation).not.toMatch(
          /(?:\bif\b[^.]*\bresume\b|\buse\b[^.]*\bresume\b|\bresume\s+(?:the|this|it|your|with)\b)/iu,
        );
        if (reason === "recreated") expect(error.remediation).toContain("lando destroy");
        else expect(error.remediation).not.toContain("lando destroy");
        if (reason === "busy") expect(error.remediation).toContain("active use");
        if (reason === "in-progress") expect(error.remediation).toContain("Wait for it to finish");
        expect(outcome.additionalErrors).toMatchObject([
          { role: "cleanup", error: { _tag: "StateStoreError" } },
        ]);
      }).pipe(Effect.scoped),
    )(),
);
