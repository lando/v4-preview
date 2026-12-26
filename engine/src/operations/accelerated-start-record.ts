import { sha256Hex } from "@lando/sdk/digest";
import { FileSyncStartError } from "@lando/sdk/errors";
import { type AppRef, type PreparedFileSyncTarget, ServiceName } from "@lando/sdk/schema";
import { defineTransitions } from "@lando/sdk/transitions";
import { Schema } from "effect";
import { appRootIdentityKey } from "./app-root-identity.ts";

const PendingStartPhase = Schema.Literals(["preparing", "sessions-ready", "apply-intent", "completed"]);

/**
 * One attempt's steps. A resumed attempt replays its start steps, so a step whose
 * effect already holds is settled. Stop keeps the attempt; destroy abandons it after disposal.
 */
export const pendingStartTransitions = defineTransitions<
  typeof PendingStartPhase.Type | "absent" | "foreign"
>()({
  "record-sessions": {
    from: ["preparing"],
    to: "sessions-ready",
    settledIn: ["sessions-ready", "apply-intent", "completed"],
  },
  "record-apply-intent": {
    from: ["sessions-ready"],
    to: "apply-intent",
    settledIn: ["apply-intent", "completed"],
  },
  complete: { from: ["apply-intent", "completed"], to: "absent", settledIn: ["absent"] },
  abandon: {
    from: ["preparing", "sessions-ready", "apply-intent", "completed"],
    to: "absent",
    settledIn: ["absent"],
  },
});

export type PendingStartStep = Exclude<keyof typeof pendingStartTransitions.edges, "abandon">;

const PendingStartFields = Schema.Struct({
  attemptId: Schema.String,
  appId: Schema.String,
  appRoot: Schema.String,
  providerId: Schema.String,
  engineId: Schema.String,
  mountPlanDigest: Schema.String,
  // Missing denotes whole-app scope, including records written before selected start.
  services: Schema.optionalKey(Schema.Array(ServiceName)),
  // The services the attempt parks, which are exactly the ones it was asked for; missing parks none.
  parkedServices: Schema.optionalKey(Schema.Array(ServiceName)),
  phase: PendingStartPhase,
  targets: Schema.Array(
    Schema.Struct({
      service: Schema.String,
      mountKey: Schema.String,
      volumeName: Schema.String,
      helperSpecDigest: Schema.String,
    }),
  ),
  sessions: Schema.Array(Schema.Struct({ name: Schema.String, specDigest: Schema.String })),
});
/**
 * The journal as stored: a parked attempt is always a selected attempt that parks some of what it
 * selected. Every read and write goes through this, so a contradictory record fails like a corrupt
 * one instead of being resumed, settled, or abandoned.
 */
export const PendingStart = PendingStartFields.check(
  Schema.makeFilter(
    ({ services, parkedServices }) =>
      parkedServices === undefined ||
      (parkedServices.length > 0 &&
        services !== undefined &&
        parkedServices.every((name) => services.includes(name))),
    { expected: "parked services that are a non-empty subset of the selected services" },
  ),
);
export type PendingStart = typeof PendingStart.Type;
const { parkedServices: _, ...unparkedFields } = PendingStartFields.fields;
const LegacyPendingStart = Schema.Struct({
  ...unparkedFields,
  phase: Schema.Literals(["preparing", "sessions-ready", "apply-intent", "retained", "completed"]),
  recoveredFrom: Schema.optionalKey(Schema.String),
});
// Version 3 adds `parkedServices`; a Lando that cannot honor it must refuse the record.
export const PENDING_START_VERSION = 3;

export const pendingStartBucketSpec = (key: string) =>
  ({
    root: "userData",
    namespace: "accelerated-starts",
    key,
    schema: PendingStart,
    version: PENDING_START_VERSION,
    codec: "json",
    mode: 0o600,
    lock: "advisory",
    onCorrupt: "fail",
    onVersionMismatch: (raw: unknown, fromVersion: number): PendingStart => {
      // Newer stamps are refused by the store before migration; this branch is older gaps only.
      if (fromVersion === 2) return Schema.decodeUnknownSync(Schema.Struct(unparkedFields))(raw);
      if (fromVersion === 1) {
        const { recoveredFrom: _, ...record } = Schema.decodeUnknownSync(LegacyPendingStart)(raw);
        return { ...record, phase: record.phase === "retained" ? "apply-intent" : record.phase };
      }
      throw new FileSyncStartError({
        engineId: "unknown",
        message: "Unknown accelerated-start journal version.",
        remediation:
          "Use the Lando version that wrote this journal; do not delete unverified recovery records.",
      });
    },
  }) as const;
export const digest = (value: unknown): string => sha256Hex(JSON.stringify(value));

export const pendingStartAtRoot = (kind: AppRef["kind"], canonicalRoot: string) =>
  pendingStartBucketSpec(`${digest(appRootIdentityKey({ kind }, canonicalRoot))}.json`);
export const recordedStartCommand = (record: PendingStart): string =>
  [
    "lando start",
    ...(record.parkedServices ?? record.services ?? []).map((service) => `-s ${service}`),
    ...(record.parkedServices === undefined ? [] : ["--park"]),
  ].join(" ");
export const journalRecovery = (path?: string) =>
  `Run \`lando start\` (or \`lando restart\` or \`lando rebuild\`) in the app root to finish the attempt. \`lando stop\` and \`lando destroy --keep-data\` also work from any phase.${path === undefined ? "" : ` Journal: \`${path}\`.`}`;

export const sameStartIdentity = (previous: PendingStart, planned: PendingStart) =>
  previous.providerId === planned.providerId &&
  previous.engineId === planned.engineId &&
  previous.mountPlanDigest === planned.mountPlanDigest &&
  previous.appId === planned.appId &&
  previous.appRoot === planned.appRoot &&
  digest(previous.services ?? null) === digest(planned.services ?? null) &&
  digest(previous.parkedServices ?? null) === digest(planned.parkedServices ?? null) &&
  digest(previous.targets) === digest(planned.targets) &&
  digest(previous.sessions) === digest(planned.sessions);

export const matchesRecordedTargets = (record: PendingStart, targets: readonly PreparedFileSyncTarget[]) =>
  targets.length === record.targets.length &&
  targets.every(({ session, endpoint }) =>
    record.targets.some(
      (target) =>
        target.service === session.service &&
        target.mountKey === session.mountKey &&
        target.volumeName === endpoint.volumeName,
    ),
  );
