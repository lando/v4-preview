import { type WorkspaceAction, WorkspaceInfo } from "@lando/sdk/schema";
import { StateStore, type StateWrite } from "@lando/sdk/services";
import { defineTransitions } from "@lando/sdk/transitions";
import { Effect, Schema } from "effect";
import { canonicalAppRoot } from "../operations/app-root-identity.ts";
import { pending } from "./client-list.ts";
import {
  StoredWorkspaceIntent,
  WorkspaceCommit,
  WorkspaceIdentifier,
  type WorkspaceIntent,
  WorkspaceOfferKey,
  WorkspaceScope,
  intentDigest,
} from "./intent.ts";
import { workspaceLedgerSchema } from "./ledger-schema.ts";
import { workspaceInstallationId } from "./state.ts";

export { pending, recordedList } from "./client-list.ts";

const machine = { alias: WorkspaceIdentifier, installationId: WorkspaceIdentifier };

// Enrollment supplies public pins, never a credential or an SSH command.
export const WorkspaceClientBinding = Schema.Struct({
  ...machine,
  user: Schema.NonEmptyString,
  host: Schema.NonEmptyString,
  port: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 65535 })),
  hostKey: Schema.NonEmptyString,
  userDataRootIdentity: Schema.NonEmptyString,
  offer: WorkspaceOfferKey,
}).check(Schema.makeFilter(({ alias }) => alias !== "local" && alias !== "auto"));
export type WorkspaceClientBinding = typeof WorkspaceClientBinding.Type;

const ClientWorkspace = Schema.Struct({
  scope: WorkspaceScope,
  machine: Schema.Struct(machine),
  info: WorkspaceInfo.check(
    Schema.makeFilter(
      (info) =>
        !info.fresh &&
        info.pending === undefined &&
        info.directory === undefined &&
        info.routes === undefined,
    ),
  ),
  lastFetchedCommit: Schema.optionalKey(WorkspaceCommit),
  revision: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  headRevision: Schema.optionalKey(Schema.Natural),
});
export type ClientWorkspace = typeof ClientWorkspace.Type;

const ClientRequest = Schema.Struct({
  intent: StoredWorkspaceIntent,
  digest: Schema.NonEmptyString,
  delivery: Schema.Literals(["unknown", "undelivered", "unfinished", "settled"]),
  // Absent on first dispatch. Every pending retry reserves a new ordinal.
  dispatchSequence: Schema.optionalKey(Schema.Natural.check(Schema.isGreaterThanOrEqualTo(2))),
  // Exclusion from the next generation says nothing about the result of this request.
  fenced: Schema.optionalKey(Schema.Literal(true)),
  admitted: Schema.optionalKey(Schema.Literal(true)),
}).check(
  Schema.makeFilter(
    ({ intent, digest, delivery, admitted }) =>
      intentDigest(intent) === digest && (!admitted || delivery === "unfinished" || delivery === "settled"),
  ),
);
export type ClientRequest = typeof ClientRequest.Type;

export const allowedRecovery = (
  {
    offerRevoked,
    fenced,
    claimReleased,
  }: {
    readonly offerRevoked: boolean;
    readonly fenced: boolean;
    readonly claimReleased: boolean;
  },
  actions: readonly WorkspaceAction[],
) => {
  if (!fenced && !offerRevoked && !claimReleased) return actions;
  const allowed = actions.filter((action) => {
    if (fenced) return action.kind === "inspect";
    if (
      offerRevoked &&
      (action.kind === "resume" || (action.kind === "supersede" && action.id === "apps:workspace:start"))
    )
      return false;
    return !(claimReleased && action.kind === "supersede" && action.id === "apps:workspace:stop");
  });
  return actions.length === allowed.length ? actions : allowed;
};

export const workspaceClientRequestTransitions = defineTransitions<ClientRequest["delivery"] | "absent">()({
  reserve: { from: ["absent"], to: "unknown" },
  resume: { from: ["unknown"], settledIn: ["unfinished", "settled"] },
  notSent: { from: ["unknown"], to: "undelivered", settledIn: ["undelivered", "unfinished", "settled"] },
  checkpoint: { from: ["unknown"], to: "unfinished", settledIn: ["unfinished", "settled", "undelivered"] },
  settle: { from: ["unknown", "unfinished"], to: "settled", settledIn: ["settled", "undelivered"] },
});

export const advanceDelivery = (
  record: ClientRequest,
  delivery: ClientRequest["delivery"],
): ClientRequest => {
  if (delivery === "unknown" || (delivery === "undelivered" && record.dispatchSequence !== undefined))
    return record;
  const operation = { unfinished: "checkpoint", settled: "settle", undelivered: "notSent" } as const;
  const step = workspaceClientRequestTransitions.step(operation[delivery], record.delivery);
  return step._tag === "Advance" && step.to !== "absent" ? { ...record, delivery: step.to } : record;
};

const unique = (values: readonly string[]) => new Set(values).size === values.length;

const OfferRevocation = Schema.Struct({
  installationId: machine.installationId,
  ...WorkspaceOfferKey.fields,
});
const revocationKey = ({ installationId, label, generation }: typeof OfferRevocation.Type) =>
  JSON.stringify([installationId, label, generation]);

const ClientProject = Schema.Struct({
  root: Schema.NonEmptyString,
  projectId: WorkspaceIdentifier,
  bindings: Schema.Array(WorkspaceClientBinding),
  workspaces: Schema.Array(ClientWorkspace),
  requests: Schema.Array(ClientRequest),
  revokedOffers: Schema.optionalKey(
    Schema.NonEmptyArray(OfferRevocation).check(Schema.makeFilter((rows) => unique(rows.map(revocationKey)))),
  ),
}).check(
  Schema.makeFilter(({ projectId, bindings, workspaces, requests }) => {
    const ids = new Set(workspaces.map(({ info }) => info.workspaceId));
    const bound = ({ scope, machine }: Pick<ClientWorkspace, "scope" | "machine">) =>
      scope.projectId === projectId &&
      (machine.alias === "local"
        ? scope.offer === undefined && machine.installationId === scope.installationId
        : scope.offer !== undefined &&
          bindings.some((b) => b.alias === machine.alias && b.installationId === machine.installationId));
    return (
      ids.size === workspaces.length &&
      unique(workspaces.map(({ info }) => info.name)) &&
      unique(bindings.map(({ alias }) => alias)) &&
      unique(requests.map(({ intent }) => intent.requestId)) &&
      workspaces.every(
        (w) => bound(w) && w.info.project === projectId && w.info.machine === w.machine.alias,
      ) &&
      requests.every((r) => bound(r.intent) && (!pending(r) || ids.has(r.intent.workspaceId)))
    );
  }),
);
export type ClientProject = typeof ClientProject.Type;

export const observeOfferRevocation = (
  project: ClientProject,
  intent: WorkspaceIntent | undefined,
  denied: boolean | undefined,
) => {
  if (
    !intent ||
    project.projectId !== intent.scope.projectId ||
    (intent.method !== "create" && intent.method !== "start") ||
    !intent.scope.offer
  )
    return { project, offerRevoked: false };
  // The original destination is frozen in the intent; an alias can now point elsewhere.
  const { label, generation } = intent.scope.offer;
  const revocation = { installationId: intent.machine.installationId, label, generation };
  const key = revocationKey(revocation);
  if (project.revokedOffers?.some((row) => revocationKey(row) === key))
    return { project, offerRevoked: true };
  return denied
    ? {
        project: {
          ...project,
          revokedOffers: [revocation, ...(project.revokedOffers ?? [])],
        } satisfies ClientProject,
        offerRevoked: true,
      }
    : { project, offerRevoked: false };
};

export const latestPending = (project: ClientProject, workspaceId: string) =>
  project.requests.findLast((request) => request.intent.workspaceId === workspaceId && pending(request));

/** The connection can be re-enrolled while a workspace drains under its original offer. */
export const recordedBinding = (
  project: ClientProject,
  target: Pick<ClientWorkspace, "scope" | "machine">,
) => {
  const binding = project.bindings.find((b) => b.alias === target.machine.alias);
  return binding && target.scope.offer ? { ...binding, offer: target.scope.offer } : undefined;
};

export const WORKSPACE_CLIENT_VERSION = 1;
export const WorkspaceClientState = workspaceLedgerSchema(
  Schema.Struct({ projects: Schema.Array(ClientProject) }),
  ({ projects }) =>
    unique(projects.map(({ root }) => root)) && unique(projects.map(({ projectId }) => projectId)),
  "workspace client projects with unique roots and IDs",
);

export const clientStore = Effect.fnUntraced(function* (repoRoot: string) {
  const root = yield* canonicalAppRoot(repoRoot);
  const store = yield* StateStore;
  const bucket = yield* store.open({
    root: "userData",
    namespace: "workspaces",
    key: "client.json",
    version: WORKSPACE_CLIENT_VERSION,
    schema: WorkspaceClientState,
    mode: 0o600,
    lock: "advisory",
    onCorrupt: "fail",
    onVersionMismatch: "fail",
    onNewerVersion: "fail",
  });
  const here = (project: ClientProject) => project.root === root;
  const edit = <A, E>(
    update: (
      project: ClientProject,
    ) => Effect.Effect<{ readonly project: ClientProject; readonly result: A }, E>,
  ) =>
    bucket.mutate((current): Effect.Effect<StateWrite<typeof WorkspaceClientState.Type, A>, E> => {
      const projects = current?.projects ?? [];
      const previous = projects.find(here) ?? {
        root,
        projectId: `project_${crypto.randomUUID()}`,
        bindings: [],
        workspaces: [],
        requests: [],
      };
      return update(previous).pipe(
        Effect.map(
          ({ project, result }): StateWrite<typeof WorkspaceClientState.Type, A> =>
            project === previous
              ? { _tag: "Keep", result }
              : { _tag: "Set", value: { projects: [...projects.filter((p) => !here(p)), project] }, result },
        ),
      );
    });
  return {
    read: bucket.get.pipe(Effect.map((current) => current?.projects.find(here))),
    installation: workspaceInstallationId.pipe(Effect.provideService(StateStore, store)),
    edit,
  };
});
export type ClientStore = Effect.Success<ReturnType<typeof clientStore>>;

export const recordFetch = (store: ClientStore, snapshot: ClientWorkspace, headCommit: string) =>
  store.edit((project) => {
    const current = project.workspaces.find((w) => w.info.workspaceId === snapshot.info.workspaceId);
    if (
      !current ||
      current.scope.projectId !== snapshot.scope.projectId ||
      current.lastFetchedCommit !== snapshot.lastFetchedCommit
    )
      return Effect.succeed({ project, result: undefined });
    const revision = current.revision + 1;
    const fetched = { ...current, lastFetchedCommit: headCommit, revision };
    const updated =
      current.revision === snapshot.revision
        ? { ...fetched, info: { ...current.info, headCommit }, headRevision: revision }
        : fetched;
    return Effect.succeed({
      project: { ...project, workspaces: project.workspaces.map((w) => (w === current ? updated : w)) },
      result: undefined,
    });
  });
