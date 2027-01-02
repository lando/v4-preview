import { ExecutionPolicyError } from "@lando/sdk/errors";
import { Clock, type Context, Effect, Redacted } from "effect";
import { type AdmissionError, ExecutionAdmission } from "./admission.ts";

export interface SessionCredential {
  readonly value: Redacted.Redacted<string>;
  /** Absolute milliseconds on the issuing clock. */
  readonly expiresAt: number;
}

type Decision = NonNullable<Context.Service.Shape<typeof ExecutionAdmission>>;
interface Reader {
  read(reference: string): Effect.Effect<string, AdmissionError>;
  check(references: Iterable<string>): Effect.Effect<void, AdmissionError>;
}

// A structural copy of admission (including its methods) has no custody.
const readers = new WeakMap<Decision, Reader>();
export const isSessionReference = (reference: string) => reference.startsWith("lando-session://");

const denied = () =>
  new ExecutionPolicyError({
    message: "The session credential is unavailable for this invocation.",
    remediation: "Use a live credential issued by the owning execution session.",
  });

export const readSessionCredential = Effect.fnUntraced(function* (reference: string) {
  const decision = yield* ExecutionAdmission;
  const read = decision && readers.get(decision)?.read;
  if (!read) return yield* denied();
  return yield* read(reference);
});

export const recheckSessionCredentials = Effect.fnUntraced(function* (references: Iterable<string>) {
  const decision = yield* ExecutionAdmission;
  const reader = decision && readers.get(decision);
  if (!reader) return yield* denied();
  yield* reader.check(references);
});

export const issueSessionCredentials = Effect.fnUntraced(function* (
  id: string,
  seeds: readonly SessionCredential[],
) {
  const clock = yield* Clock.Clock;
  const records = new Map<string, SessionCredential>();
  const now = clock.currentTimeMillisUnsafe();
  if (seeds.some(({ expiresAt }) => !Number.isSafeInteger(expiresAt) || expiresAt <= now))
    return yield* denied();
  const grants = seeds.map(({ value, expiresAt }) => {
    const reference = `lando-session://${id}/${crypto.randomUUID()}`;
    records.set(reference, { value, expiresAt });
    return Object.freeze({
      reference,
      revoke: Effect.sync(() => {
        records.delete(reference);
      }),
    });
  });
  const current = (reference: string) => {
    const record = records.get(reference);
    if (record && clock.currentTimeMillisUnsafe() < record.expiresAt) return record;
    records.delete(reference);
    return undefined;
  };
  // Verify each batch in one turn, with the issuing clock even under caller overrides.
  const check = (references: Iterable<string>) =>
    Effect.suspend(() => {
      for (const reference of references) if (!current(reference)) return Effect.fail(denied());
      return Effect.void;
    });
  return {
    grants: Object.freeze(grants),
    clear: () => records.clear(),
    check,
    bind: (decision: Decision, used: Set<string>, live: Effect.Effect<void, AdmissionError>) => {
      readers.set(decision, {
        check: (references) => live.pipe(Effect.andThen(check(references))),
        read: Effect.fnUntraced(function* (reference) {
          yield* live;
          const record = current(reference);
          if (!record) return yield* denied();
          used.add(reference);
          return Redacted.value(record.value);
        }),
      });
    },
  };
});
