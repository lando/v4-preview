import { expect, test } from "bun:test";
import { Deferred, Effect, Fiber } from "effect";
import type { WorkspaceIntent } from "../../src/workspaces/intent.ts";
import { builder, create, lost, onDisk } from "./client-fixture.ts";
import { fixture } from "./target-fixture.ts";

const remote = { ...create, machine: builder.alias };
const ssh = ({ scope }: Pick<WorkspaceIntent, "scope">) =>
  ({ origin: "ssh", installationId: scope.installationId }) as const;

const peerForOffer = Effect.gen(function* () {
  const peer = yield* fixture();
  yield* peer.target.publishOffer({
    ...builder.offer,
    repository: peer.repository,
    maxWorkspaces: 1,
    maxTransferBytes: create.maxTransferBytes,
    requireWorkspaceTrust: false,
    allow: [],
  });
  return {
    target: peer.target,
    binding: { ...builder, installationId: peer.machine.installationId },
    dispatch: (intent: WorkspaceIntent) => peer.run(intent, ssh(intent)),
  };
});

test(
  "an unanswered SSH start stops offering resume when status observes revocation before any denial",
  onDisk(({ open }) =>
    Effect.gen(function* () {
      const peer = yield* peerForOffer;
      const client = yield* open();
      yield* client.bind(peer.binding);
      const { workspaceId } = yield* client.mutate(remote, peer.dispatch);
      yield* client.mutate({ method: "stop", workspace: workspaceId }, peer.dispatch);
      const unanswered = yield* Effect.flip(client.mutate({ method: "start", workspace: workspaceId }, lost));
      if (unanswered._tag !== "WorkspaceUncertainError" || !unanswered.context)
        return yield* Effect.die(unanswered);
      const { requestId } = unanswered.context.receipt;
      const read = (query: Omit<Parameters<typeof peer.target.status>[0], "origin">) =>
        peer.target.status({ ...query, origin: ssh(query) });
      const active = yield* client.status(workspaceId, read, requestId);
      expect(active.next.map(({ kind }) => kind)).toEqual(["inspect", "resume"]);
      yield* peer.target.revokeOffer(builder.offer.label);

      const revoked = yield* client.status(workspaceId, read, requestId);

      expect(revoked.pending).toEqual({ requestId, method: "start", delivery: "unknown" });
      expect(revoked.workspace).toMatchObject({ workspaceId, generation: 2, state: "stopped" });
      expect(revoked.next.map(({ kind }) => kind)).toEqual(["inspect"]);
    }).pipe(Effect.scoped),
  ),
);

test(
  "a revoked start denial suppresses recovery for an earlier unanswered start of the same offer",
  onDisk(({ open }) =>
    Effect.gen(function* () {
      const peer = yield* peerForOffer;
      const client = yield* open();
      yield* client.bind(peer.binding);
      const { workspaceId } = yield* client.mutate(remote, peer.dispatch);
      yield* client.mutate({ method: "stop", workspace: workspaceId }, peer.dispatch);
      const start = { method: "start", workspace: workspaceId } as const;
      const unanswered = yield* Effect.flip(client.mutate(start, lost));
      const receipt = "context" in unanswered ? unanswered.context?.receipt : undefined;
      if (!receipt || typeof receipt === "string") return yield* Effect.die(unanswered);
      const { requestId } = receipt;
      expect(receipt.next.map(({ kind }) => kind)).toEqual(["inspect", "resume"]);
      const read = (query: Omit<Parameters<typeof peer.target.status>[0], "origin">) =>
        peer.target.status({ ...query, origin: ssh(query) });
      const started = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const inFlight = yield* Effect.forkScoped(
        client.status(
          workspaceId,
          (query) =>
            read(query).pipe(
              Effect.tap(() => Deferred.succeed(started, undefined)),
              Effect.tap(() => Deferred.await(release)),
            ),
          requestId,
        ),
      );
      yield* Deferred.await(started).pipe(Effect.timeout("2 seconds"));
      yield* peer.target.revokeOffer(builder.offer.label);
      expect(yield* Effect.flip(client.mutate(start, peer.dispatch))).toMatchObject({
        denial: "revoked",
        context: { receipt: { delivery: "settled" } },
      });
      const reopened = yield* open();
      yield* Deferred.succeed(release, undefined);

      const stale = yield* Fiber.join(inFlight);
      const status = yield* reopened.status(workspaceId, read, requestId);
      const retry = yield* Effect.flip(reopened.mutate({ method: "start", requestId }, lost));

      for (const observed of [stale, status]) {
        expect(observed).toMatchObject({ pending: { requestId, delivery: "unknown" } });
        expect(observed.next.map(({ kind }) => kind)).toEqual(["inspect"]);
      }
      expect(retry).toMatchObject({
        reason: "response-lost",
        context: { receipt: { requestId, delivery: "unknown", next: [{ kind: "inspect" }] } },
      });
    }).pipe(Effect.scoped),
  ),
);

test(
  "a settled create refusal retains revocation only for its project, target installation, and frozen offer",
  onDisk(({ open }) =>
    Effect.gen(function* () {
      const peer = yield* peerForOffer;
      const client = yield* open();
      yield* client.bind(peer.binding);
      const holder = yield* client.mutate({ ...remote, name: "holder" }, peer.dispatch);
      yield* peer.target.revokeOffer(builder.offer.label);
      expect(yield* Effect.flip(client.mutate(remote, peer.dispatch))).toMatchObject({
        denial: "revoked",
        context: { receipt: { delivery: "settled" } },
      });
      const reopened = yield* open();
      expect(yield* reopened.list).toMatchObject([{ workspaceId: holder.workspaceId }]);
      const otherProject = yield* open("second");
      yield* otherProject.bind(peer.binding);
      const { binding } = peer;

      for (const input of [
        { method: "stop", workspace: holder.workspaceId },
        { method: "remove", workspace: holder.workspaceId },
      ] as const) {
        const retirement = yield* Effect.flip(reopened.mutate(input, lost));
        expect(retirement).toMatchObject({
          context: { receipt: { next: [{ kind: "inspect" }, { kind: "resume" }] } },
        });
      }
      const isolated = yield* Effect.flip(otherProject.mutate(remote, lost));
      expect(isolated).toMatchObject({
        context: { receipt: { next: [{ kind: "inspect" }, { kind: "resume" }] } },
      });
      for (const [name, selected] of [
        ["other-installation", { ...binding, installationId: "another-target" }],
        ["other-offer", { ...binding, offer: { ...binding.offer, label: "another-offer" } }],
        ["other-generation", { ...binding, offer: { ...binding.offer, generation: "another-generation" } }],
        ["same-offer", binding],
      ] as const) {
        const enrolled = { ...selected, alias: name };
        yield* reopened.bind(enrolled);
        const result = yield* Effect.flip(
          reopened.mutate({ ...remote, machine: enrolled.alias, name }, lost),
        );
        expect(result).toMatchObject({
          reason: "response-lost",
          context: {
            receipt: {
              delivery: "unknown",
              next: name === "same-offer" ? [{ kind: "inspect" }] : [{ kind: "inspect" }, { kind: "resume" }],
            },
          },
        });
      }
    }).pipe(Effect.scoped),
  ),
);

test.each(["unbind", "replace", "late denial"] as const)(
  "offer revocation survives %s and reopening the project",
  (change) =>
    onDisk(({ open }) =>
      Effect.gen(function* () {
        const peer = yield* peerForOffer;
        const client = yield* open();
        const alternate = { ...peer.binding, alias: "kept" };
        const replacement = { ...peer.binding, installationId: "replacement-target" };
        yield* client.bind(peer.binding);
        yield* client.bind(alternate);
        yield* client.mutate({ ...remote, name: "holder", machine: alternate.alias }, peer.dispatch);
        yield* peer.target.revokeOffer(builder.offer.label);
        const sent = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const deny = Effect.flip(
          client.mutate(remote, (intent) =>
            change === "late denial"
              ? peer
                  .dispatch(intent)
                  .pipe(
                    Effect.tapError(() =>
                      Deferred.succeed(sent, undefined).pipe(Effect.andThen(Deferred.await(release))),
                    ),
                  )
              : peer.dispatch(intent),
          ),
        );

        const inFlight = change === "late denial" ? yield* Effect.forkScoped(deny) : undefined;
        if (inFlight) yield* Deferred.await(sent).pipe(Effect.timeout("2 seconds"));
        else
          expect(yield* deny).toMatchObject({
            denial: "revoked",
            context: { receipt: { delivery: "settled" } },
          });
        if (change !== "replace") yield* client.unbind(peer.binding.alias, change === "late denial");
        yield* client.bind(replacement);
        if (inFlight) {
          yield* Deferred.succeed(release, undefined);
          expect(yield* Fiber.join(inFlight)).toMatchObject({ denial: "revoked" });
        }
        const reopened = yield* open();

        for (const [alias, next] of [
          [replacement.alias, [{ kind: "inspect" }, { kind: "resume" }]],
          [alternate.alias, [{ kind: "inspect" }]],
        ] as const) {
          const failure = yield* Effect.flip(
            reopened.mutate({ ...remote, machine: alias, name: alias }, lost),
          );
          expect(failure).toMatchObject({
            reason: "response-lost",
            context: { receipt: { delivery: "unknown", next } },
          });
        }
        const rebound = { ...peer.binding, alias: "rebound" };
        yield* reopened.bind(rebound);
        const again = yield* open();
        const lostAfterRebind = yield* Effect.flip(again.mutate({ ...remote, machine: rebound.alias }, lost));
        expect(lostAfterRebind).toMatchObject({
          reason: "response-lost",
          context: { receipt: { delivery: "unknown", next: [{ kind: "inspect" }] } },
        });
      }).pipe(Effect.scoped),
    )(),
);
