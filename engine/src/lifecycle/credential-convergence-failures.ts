/**
 * Catalog database services whose last credential convergence failed, per app owner. A kept,
 * unchanged service is otherwise skipped by activation, so this record is what makes the next
 * start retry the convergence its warning promised. A verified convergence clears the entry,
 * whatever proved it (activation or `db:creds:apply`); teardown forgets the whole record.
 *
 * The record is advisory and fails toward retry. A record that cannot be decoded or read is
 * `unknown`, so activation treats every kept catalog database as pending and converges it once.
 * The next write replaces a corrupt file with the true state, assuming every candidate the writer
 * knows of is still pending unless its outcome says otherwise; teardown removes it outright. A
 * read or write failure other than corruption warns and continues, so the record never fails
 * the command that touched it.
 */

import type { StateStoreError } from "@lando/sdk/errors";
import { ServiceName } from "@lando/sdk/schema";
import { StateStore, type StateStoreShape, type StateWrite } from "@lando/sdk/services";
import { defineTransitions, illegalTransitionMessage, planTransition } from "@lando/sdk/transitions";
import { storeErrorRemediation } from "@lando/state-store";
import { Effect, Schema } from "effect";
import { publishCommandWarnings } from "../services/command-warnings.ts";

export const CREDENTIAL_CONVERGENCE_FAILURES_VERSION = 1 as const;

export const CredentialConvergenceFailures = Schema.Struct({ services: Schema.Array(ServiceName) });
type CredentialConvergenceFailures = typeof CredentialConvergenceFailures.Type;

/**
 * Membership of one service in `services`: `present` means its last convergence failed. Service
 * writes act on that one entry; `forget` acts on every entry at once. The file exists only while
 * some service is present.
 */
export const credentialConvergenceFailureTransitions = defineTransitions<"absent" | "present">()({
  "record-failure": { from: ["absent"], to: "present", settledIn: ["present"] },
  "record-verified": { from: ["present"], to: "absent", settledIn: ["absent"] },
  forget: { from: ["present"], to: "absent", settledIn: ["absent"] },
});

/** What the record says: the remembered services, or nothing trustworthy at all. */
export type RememberedFailures =
  | { readonly kind: "known"; readonly services: ReadonlySet<ServiceName> }
  | { readonly kind: "unknown" };

export const failedBefore = (remembered: RememberedFailures, service: ServiceName): boolean => {
  switch (remembered.kind) {
    case "known":
      return remembered.services.has(service);
    case "unknown":
      return true;
  }
};

export interface CredentialConvergenceOutcome {
  readonly service: ServiceName;
  readonly outcome: "failed" | "verified";
}

type CredentialConvergenceWrite =
  | { readonly operation: "record-failure" | "record-verified"; readonly service: ServiceName }
  | { readonly operation: "forget" };

const bucket = (store: StateStoreShape, ownerKey: string) =>
  store.open({
    root: "userData",
    namespace: "credential-convergence-failures",
    key: `${ownerKey}.json`,
    schema: CredentialConvergenceFailures,
    version: CREDENTIAL_CONVERGENCE_FAILURES_VERSION,
    codec: "json",
    lock: "advisory",
    onCorrupt: "fail",
  });

/** Only a read can find an undecodable document; an encode failure on write is not corruption. */
const corrupt = (error: StateStoreError) => error.reason === "decode" && error.operation === "get";

const UNAVAILABLE_REMEDIATION =
  "Restore access to credential-convergence-failures in your Lando data directory. Until then, restarting a database service checks its credentials again.";

const unavailable =
  (operation: "read" | "write") =>
  (error: StateStoreError): Effect.Effect<void> =>
    publishCommandWarnings([
      {
        code: "LANDO_DATABASE_CREDENTIAL_RETRY_NOT_RECORDED",
        message:
          operation === "read"
            ? "Lando could not read its record of failed database credential checks, so this run checks every Lando-managed database it keeps."
            : "Lando could not save its record of failed database credential checks, so an unchanged start may not retry a failed check.",
        // A lock timeout names its holder and a newer record names the Lando version that wrote it.
        remediation:
          error.reason === "lock" ? error.remediation : storeErrorRemediation(error, UNAVAILABLE_REMEDIATION),
        context: { operation },
      },
    ]);

/** One write applied to the record: a service write reads that service's entry, `forget` the record's presence. */
const applyWrite = (
  current: CredentialConvergenceFailures | null,
  write: CredentialConvergenceWrite,
): CredentialConvergenceFailures | null => {
  const services = current?.services ?? [];
  const subject = write.operation === "forget" ? undefined : write.service;
  const others = services.filter((name) => name !== subject);
  const from =
    subject === undefined
      ? current === null
        ? "absent"
        : "present"
      : services.includes(subject)
        ? "present"
        : "absent";
  const plan = planTransition(credentialConvergenceFailureTransitions, write.operation, from, (to) => {
    if (subject === undefined) return null;
    const next = to === "present" ? [...others, subject].sort() : others;
    return next.length === 0 ? null : { services: next };
  });
  switch (plan._tag) {
    case "Keep":
      return current;
    case "Write":
      return plan.value;
    case "Illegal":
      // Every state is a `from` or `settledIn` of every edge, so the table cannot refuse.
      throw new Error(
        illegalTransitionMessage("The credential convergence record", write.operation, plan.verdict),
      );
  }
};

/** Writes in order from `start`; the store writes only when the result differs from `stored`. */
const planWrites = (
  stored: CredentialConvergenceFailures | null,
  start: CredentialConvergenceFailures | null,
  writes: readonly CredentialConvergenceWrite[],
): StateWrite<CredentialConvergenceFailures, void> => {
  const next = writes.reduce(applyWrite, start);
  if (next === stored) return { _tag: "Keep", result: undefined };
  return next === null
    ? { _tag: "Remove", result: undefined }
    : { _tag: "Set", value: next, result: undefined };
};

/**
 * Apply `writes` under the record's lock. A corrupt file is removed and the writes are applied
 * to `assumed`, the services the writer must still treat as pending without a trustworthy record.
 * `false` means the write failed, with a warning.
 */
const write = (
  store: StateStoreShape,
  ownerKey: string,
  writes: readonly CredentialConvergenceWrite[],
  assumed: readonly ServiceName[],
) =>
  Effect.flatMap(bucket(store, ownerKey), (records) => {
    const apply = (base: CredentialConvergenceFailures | null) =>
      records.mutate((current) => Effect.sync(() => planWrites(current, current ?? base, writes)));
    return apply(null).pipe(
      Effect.catchIf(corrupt, () =>
        records.remove.pipe(
          Effect.andThen(apply(assumed.length === 0 ? null : { services: [...assumed].sort() })),
        ),
      ),
    );
  }).pipe(
    Effect.as(true),
    Effect.catchTag("StateStoreError", (error) => unavailable("write")(error).pipe(Effect.as(false))),
  );

/** An unreadable record warns; a corrupt one is repaired by the next write without a warning. */
export const readCredentialConvergenceFailures = Effect.fn("CredentialConvergenceFailures.read")(function* (
  store: StateStoreShape,
  ownerKey: string,
) {
  return yield* Effect.flatMap(bucket(store, ownerKey), (records) => records.get).pipe(
    Effect.map(
      (record): RememberedFailures => ({ kind: "known", services: new Set(record?.services ?? []) }),
    ),
    Effect.catchTag("StateStoreError", (error) =>
      Effect.as(corrupt(error) ? Effect.void : unavailable("read")(error), { kind: "unknown" } as const),
    ),
  );
});

/**
 * Record convergence outcomes. `candidates` names every catalog database the caller knows of:
 * if the file is corrupt, those without an outcome here stay pending.
 */
export const recordCredentialConvergence = Effect.fn("CredentialConvergenceFailures.record")(function* (
  store: StateStoreShape,
  ownerKey: string,
  outcomes: readonly CredentialConvergenceOutcome[],
  candidates: readonly ServiceName[],
) {
  yield* write(
    store,
    ownerKey,
    outcomes.map(({ service, outcome }) => ({
      operation: outcome === "failed" ? "record-failure" : "record-verified",
      service,
    })),
    candidates,
  );
});

/** Teardown removed the containers, so the next start converges every catalog database anyway. */
export const forgetCredentialConvergenceFailures = Effect.fn("CredentialConvergenceFailures.forget")(
  function* (ownerKey: string) {
    return yield* write(yield* StateStore, ownerKey, [{ operation: "forget" }], []);
  },
);
