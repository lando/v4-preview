import type { StateStoreError } from "@lando/sdk/errors";
import { StateStore, type StateStoreShape, type StateWrite } from "@lando/sdk/services";
import { defineTransitions, illegalTransitionMessage, planTransition } from "@lando/sdk/transitions";
import { storeErrorRemediation } from "@lando/state-store";
import { Effect, Schema } from "effect";
import { publishCommandWarnings } from "../services/command-warnings.ts";

export const CONFIG_UPGRADE_STATE_VERSION = 1 as const;

export const ConfigUpgradeReceipts = Schema.Struct({
  shown: Schema.Array(Schema.String),
  dismissed: Schema.Array(Schema.String),
});
export type ConfigUpgradeReceipts = typeof ConfigUpgradeReceipts.Type;

export const ConfigUpgradeStore = Schema.Record(Schema.String, ConfigUpgradeReceipts);
export type ConfigUpgradeStore = typeof ConfigUpgradeStore.Type;

export const EMPTY_CONFIG_UPGRADE_RECEIPTS: ConfigUpgradeReceipts = { shown: [], dismissed: [] };

export const configUpgradeReceiptTransitions = defineTransitions<"absent" | "present">()({
  mark: { from: ["absent"], to: "present", settledIn: ["present"] },
  dismiss: { from: ["absent"], to: "present", settledIn: ["present"] },
  forget: { from: ["present"], to: "absent", settledIn: ["absent"] },
});

const bucket = (store: StateStoreShape) =>
  store.open({
    root: "userData",
    key: "config-upgrades.json",
    schema: ConfigUpgradeStore,
    version: CONFIG_UPGRADE_STATE_VERSION,
    codec: "json",
    lock: "advisory",
    onCorrupt: "fail",
    mode: 0o600,
  });

const uniqueSorted = (values: readonly string[]): readonly string[] => [...new Set(values)].sort();

const emptyReceipts = (receipts: ConfigUpgradeReceipts): boolean =>
  receipts.shown.length === 0 && receipts.dismissed.length === 0;

type ReceiptField = "shown" | "dismissed";

const applyMembership = (
  current: ConfigUpgradeStore | null,
  appRoot: string,
  field: ReceiptField,
  id: string,
  operation: "mark" | "dismiss" | "forget",
): ConfigUpgradeStore | null => {
  const existing = current?.[appRoot] ?? EMPTY_CONFIG_UPGRADE_RECEIPTS;
  const from = existing[field].includes(id) ? "present" : "absent";
  const plan = planTransition(configUpgradeReceiptTransitions, operation, from, (to) => {
    const nextField =
      to === "present"
        ? uniqueSorted([...existing[field], id])
        : existing[field].filter((item) => item !== id);
    const next: ConfigUpgradeReceipts = { ...existing, [field]: nextField };
    const rest = { ...(current ?? {}) };
    if (emptyReceipts(next)) {
      delete rest[appRoot];
      return Object.keys(rest).length === 0 ? null : rest;
    }
    return { ...rest, [appRoot]: next };
  });
  switch (plan._tag) {
    case "Keep":
      return current;
    case "Write":
      return plan.value;
    case "Illegal":
      throw new Error(illegalTransitionMessage("The config upgrade receipt", operation, plan.verdict));
  }
};

const planWrite = (
  stored: ConfigUpgradeStore | null,
  next: ConfigUpgradeStore | null,
): StateWrite<ConfigUpgradeStore, void> => {
  if (next === stored) return { _tag: "Keep", result: undefined };
  return next === null
    ? { _tag: "Remove", result: undefined }
    : { _tag: "Set", value: next, result: undefined };
};

const UNAVAILABLE_REMEDIATION =
  "Restore access to config-upgrades.json in your Lando data directory. Until then, upgrade notices may repeat.";

const unavailable = (operation: "read" | "write") => (error: StateStoreError) =>
  publishCommandWarnings([
    {
      code: "LANDO_CONFIG_UPGRADE_STATE_UNAVAILABLE",
      message:
        operation === "read"
          ? "Lando could not read config upgrade notice state, so it will not mark notices as shown."
          : "Lando could not save config upgrade notice state.",
      remediation:
        error.reason === "lock" ? error.remediation : storeErrorRemediation(error, UNAVAILABLE_REMEDIATION),
      context: { operation },
    },
  ]);

export const readConfigUpgradeReceipts = Effect.fn("ConfigUpgradeState.read")(function* (appRoot: string) {
  const store = yield* StateStore;
  return yield* Effect.flatMap(bucket(store), (records) => records.get).pipe(
    Effect.map((current) => current?.[appRoot] ?? EMPTY_CONFIG_UPGRADE_RECEIPTS),
    Effect.catchTag("StateStoreError", (error) =>
      unavailable("read")(error).pipe(Effect.as(EMPTY_CONFIG_UPGRADE_RECEIPTS)),
    ),
  );
});

const mutateReceipts = (
  appRoot: string,
  field: ReceiptField,
  id: string,
  operation: "mark" | "dismiss" | "forget",
) =>
  Effect.gen(function* () {
    const store = yield* StateStore;
    const records = yield* bucket(store);
    yield* records.mutate((current) =>
      Effect.sync(() => planWrite(current, applyMembership(current, appRoot, field, id, operation))),
    );
  }).pipe(Effect.catchTag("StateStoreError", (error) => unavailable("write")(error)));

export const markConfigUpgradeShown = (appRoot: string, ids: ReadonlyArray<string>) =>
  Effect.forEach(ids, (id) => mutateReceipts(appRoot, "shown", id, "mark"), { discard: true });

export const dismissConfigUpgrade = (appRoot: string, id: string) =>
  mutateReceipts(appRoot, "dismissed", id, "dismiss");

export const forgetConfigUpgradeApp = Effect.fn("ConfigUpgradeState.forget")(function* (appRoot: string) {
  const store = yield* StateStore;
  return yield* Effect.flatMap(bucket(store), (records) =>
    records.mutate((current) => {
      if (current === null || current[appRoot] === undefined)
        return Effect.succeed({ _tag: "Keep" as const, result: false });
      const rest = { ...current };
      delete rest[appRoot];
      return Effect.succeed(
        Object.keys(rest).length === 0
          ? { _tag: "Remove" as const, result: true }
          : { _tag: "Set" as const, value: rest, result: true },
      );
    }),
  ).pipe(
    Effect.as(true),
    Effect.catchTag("StateStoreError", (error) => unavailable("write")(error).pipe(Effect.as(false))),
  );
});
