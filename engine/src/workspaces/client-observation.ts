import type { WorkspaceInfo, WorkspaceReceipt, WorkspaceStatus } from "@lando/sdk/schema";
import { Effect } from "effect";
import { admissionEvidence, followsAdmittedObservation, observeWorkspace } from "./client-progress.ts";
import { foreignObservation, matchesReceipt, wrongAnswer } from "./client-reply.ts";
import {
  type ClientProject,
  type ClientRequest,
  type ClientStore,
  type ClientWorkspace,
  advanceDelivery,
  observeOfferRevocation,
  pending,
} from "./client-state.ts";

type Answer = {
  readonly before: ClientWorkspace | undefined;
  readonly info: WorkspaceInfo | undefined;
  readonly request: ClientRequest | undefined;
  readonly delivery: WorkspaceReceipt["delivery"];
  readonly removed: boolean;
  readonly failure: "none" | "admitted" | "unproven";
  readonly missing?: boolean;
  readonly revoked?: boolean;
  readonly source?: "receipt";
};

type Learned = {
  readonly request: ClientRequest | undefined;
  readonly preferredObservation: WorkspaceInfo | undefined;
  readonly offerRevoked: boolean;
  readonly fenced: boolean;
  readonly claimReleased: boolean;
  readonly retiredDelivery?: WorkspaceReceipt["delivery"] | undefined;
};

const failureKind = (failed: boolean, completed: WorkspaceReceipt["completed"]): Answer["failure"] =>
  !failed ? "none" : completed === undefined ? "unproven" : "admitted";

const learn = (store: ClientStore, answer: Answer) => {
  const { before, info, request, delivery, removed, failure, revoked, missing } = answer;
  if (
    request?.intent.method === "create" &&
    delivery === "settled" &&
    !removed &&
    failure === "none" &&
    info?.state === "pending"
  )
    return Effect.fail(wrongAnswer());
  if (before && info && (info.name !== before.info.name || info.commit !== before.info.commit))
    return Effect.fail(wrongAnswer());
  if (!before && !revoked) return Effect.succeed(undefined);
  return store.edit<Learned | undefined, ReturnType<typeof wrongAnswer>>(
    Effect.fnUntraced(function* (storedProject: ClientProject) {
      const { project, offerRevoked } = observeOfferRevocation(storedProject, request?.intent, revoked);
      const recovery = { offerRevoked, fenced: false, claimReleased: false };
      const original =
        request &&
        project.requests.find(
          (r) => r.intent.requestId === request.intent.requestId && r.digest === request.digest,
        );
      const current =
        before && project.workspaces.find((w) => w.info.workspaceId === before.info.workspaceId);
      if (!before || !current || (request && !original)) {
        // Without the row, a failed send cannot rule out an overlapping retry.
        const prior = original ?? request;
        const evidence = !original && delivery === "undelivered" ? "unknown" : delivery;
        return {
          project,
          result: {
            ...recovery,
            request: undefined,
            preferredObservation: undefined,
            retiredDelivery: prior && advanceDelivery(prior, evidence).delivery,
          },
        };
      }
      const { workspaceId } = before.info;
      const advanced = original && advanceDelivery(original, delivery);
      const proof =
        original?.delivery === "unfinished" ||
        delivery === "unfinished" ||
        (delivery === "settled" && failure !== "unproven");
      const next =
        proof && advanced && !advanced.admitted && advanced.delivery !== "undelivered"
          ? { ...advanced, admitted: true as const }
          : advanced;
      const release =
        original?.intent.method === "create" &&
        pending(original) &&
        current.info.state === "pending" &&
        (next?.delivery === "undelivered" ||
          (failure !== "none" && next?.delivery === "settled" && !info && !next.admitted));
      if (removed || release) {
        return {
          project: {
            ...project,
            workspaces: project.workspaces.filter((w) => w !== current),
            requests: project.requests.map((r) =>
              r.intent.workspaceId !== workspaceId
                ? r
                : !removed && r === original && next
                  ? next
                  : advanceDelivery(r, removed ? "settled" : delivery),
            ),
          },
          result: removed ? undefined : { ...recovery, request: next, preferredObservation: undefined },
        };
      }
      const priorGeneration = current.info.generation ?? 0;
      const generation = info?.generation ?? 0;
      const sameRevision = before.revision === current.revision;
      const sameAttempt = original?.dispatchSequence === request?.dispatchSequence;
      // A retry can return an old settlement. A later reservation alone does not make this send a retry.
      const possibleReplay =
        answer.source === "receipt" && delivery === "settled" && request?.dispatchSequence !== undefined;
      // A checkpoint already observed for this exact ID proves admission even if
      // its terminal receipt omits completed steps.
      const progress =
        delivery === "unfinished"
          ? "checkpoint"
          : delivery === "settled" && next?.admitted
            ? "terminal"
            : "other";
      const followsIntermediate = followsAdmittedObservation(current.info, info, {
        original,
        sameAttempt,
        kind: progress,
      });
      const newer =
        generation > priorGeneration ||
        (generation === priorGeneration && sameRevision && !possibleReplay) ||
        followsIntermediate;
      // A carried-forward HEAD does not outrank a new read in the terminal answer.
      const interveningHead =
        followsIntermediate && (current.headRevision ?? 0) > before.revision
          ? current.info.headCommit
          : undefined;
      const replacement =
        info && interveningHead !== undefined ? { ...info, headCommit: interveningHead } : undefined;
      const refreshed = info && newer ? observeWorkspace(current, info, interveningHead) : current;
      const { bases, floor: fence } = admissionEvidence(project.requests, refreshed.info, next);
      // An admitted checkpoint owns intent.generation + 1. A later generation fences
      // it, but says nothing about the outcome of an unacknowledged request.
      const requests = project.requests.map((row) => {
        const learned = row === original && next ? next : row;
        if (learned.intent.workspaceId !== workspaceId) return learned;
        if (learned.delivery === "unfinished" && learned.intent.generation + 1 < fence)
          return advanceDelivery(learned, "settled");
        if (learned.delivery !== "unknown" || learned.fenced) return learned;
        // An unknown row cannot itself be the admitted owner of this slot.
        const competing = bases.has(learned.intent.generation);
        const absentAfterAdmission = row === original && missing && generation > learned.intent.generation;
        return competing || absentAfterAdmission ? { ...learned, fenced: true as const } : learned;
      });
      const observedRequest =
        original && requests.find((row) => row.intent.requestId === original.intent.requestId);
      const checkpointGeneration = request && request.intent.generation + 1;
      const result = {
        ...recovery,
        request: observedRequest,
        preferredObservation: info && !newer ? current.info : replacement,
        fenced:
          observedRequest?.fenced === true ||
          (checkpointGeneration !== undefined && checkpointGeneration < fence),
        claimReleased:
          checkpointGeneration !== undefined &&
          (info !== undefined || !sameRevision) &&
          checkpointGeneration === refreshed.info.generation &&
          refreshed.info.claim === undefined,
      };
      if (refreshed === current && requests.every((row, index) => row === project.requests[index]))
        return { project, result };
      return {
        project: {
          ...project,
          workspaces: project.workspaces.map((w) => (w === current ? refreshed : w)),
          requests,
        },
        result,
      };
    }),
  );
};

export const learnReceipt = (
  store: ClientStore,
  prepared: { readonly request: ClientRequest; readonly workspace: ClientWorkspace | undefined },
  answer: {
    readonly receipt: WorkspaceReceipt;
    readonly failed: boolean;
    readonly removed: boolean;
    readonly revoked?: boolean;
    readonly primaryReceipt?: WorkspaceReceipt | undefined;
  },
) => {
  const { request, workspace } = prepared;
  const { receipt, failed } = answer;
  if (
    !matchesReceipt(request.intent, receipt, workspace?.info) ||
    (answer.primaryReceipt && !matchesReceipt(request.intent, answer.primaryReceipt, workspace?.info)) ||
    (answer.removed &&
      (receipt.delivery !== "settled" ||
        (answer.primaryReceipt && answer.primaryReceipt.delivery !== "settled")))
  )
    return Effect.fail(wrongAnswer());
  // A replay is an answer about the old operation, not a fresh observation.
  const before = pending(request) || answer.removed ? workspace : undefined;
  return learn(store, {
    before,
    info: receipt.workspace,
    request,
    delivery: receipt.delivery,
    removed: answer.removed || (!failed && receipt.method === "remove" && receipt.delivery === "settled"),
    failure: failureKind(failed, receipt.completed),
    source: "receipt",
    ...(answer.revoked && { revoked: true }),
  });
};

export const learnStatus = (
  store: ClientStore,
  query: { readonly workspace: ClientWorkspace; readonly request: ClientRequest | undefined },
  status: WorkspaceStatus | "removed",
) => {
  const { workspace, request } = query;
  const subject = { before: workspace, request };
  if (status === "removed") {
    return learn(store, { ...subject, info: undefined, delivery: "settled", removed: true, failure: "none" });
  }
  const reply = status.pending;
  const marker = status.workspace?.pending;
  const removed = reply?.outcome === "removed";
  const target =
    reply && request ? request.intent : { ...workspace, workspaceId: workspace.info.workspaceId };
  if (
    (reply && !request) ||
    (marker && (marker.requestId !== request?.intent.requestId || marker.method !== request.intent.method)) ||
    (reply?.delivery === "settled" && !reply.outcome) ||
    (removed && reply?.delivery !== "settled") ||
    foreignObservation(target, { ...status, ...reply })
  )
    return Effect.fail(wrongAnswer());
  return learn(store, {
    ...subject,
    info: status.workspace,
    // A target with no record cannot establish non-delivery.
    delivery: reply?.delivery === "undelivered" ? "unknown" : (reply?.delivery ?? "unknown"),
    missing: reply?.delivery === "unknown" && marker === undefined,
    removed:
      removed || (reply?.method === "remove" && reply.delivery === "settled" && reply.outcome === "success"),
    failure: failureKind(reply?.delivery === "settled" && reply.outcome !== "success", reply?.completed),
  });
};
