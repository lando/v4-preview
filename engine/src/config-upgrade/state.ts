import type { StateStoreError } from "@lando/sdk/errors";
import { StateStore } from "@lando/sdk/services";
import { defineTransitions, illegalTransitionMessage, planTransition } from "@lando/sdk/transitions";
import { storeErrorRemediation } from "@lando/state-store";
import { Effect, Schema } from "effect";
import { publishCommandWarnings } from "../services/command-warnings.ts";

export const CONFIG_UPGRADE_STATE_VERSION = 1 as const;

const ConfigUpgradeStates = Schema.Record(Schema.String, Schema.Literals(["shown", "dismissed"]));
/** What the user has done about each upgrade in one app, by upgrade id. */
export type ConfigUpgradeStates = typeof ConfigUpgradeStates.Type;

/** By canonical app root. An app without states has no entry, and a file without apps is removed. */
export const ConfigUpgradeStore = Schema.Record(Schema.String, ConfigUpgradeStates);

export const configUpgradeStateTransitions = defineTransitions<"absent" | "shown" | "dismissed">()({
  show: { from: ["absent"], to: "shown", settledIn: ["shown", "dismissed"] },
  dismiss: { from: ["absent", "shown"], to: "dismissed", settledIn: ["dismissed"] },
  forget: { from: ["shown", "dismissed"], to: "absent", settledIn: ["absent"] },
});

export const openConfigUpgradeStates = Effect.flatMap(StateStore, (store) =>
  store.open({
    root: "userData",
    key: "config-upgrades.json",
    schema: ConfigUpgradeStore,
    version: CONFIG_UPGRADE_STATE_VERSION,
    codec: "json",
    lock: "advisory",
    onCorrupt: "fail",
    mode: 0o600,
  }),
);

const applyOperation = (
  states: ConfigUpgradeStates,
  operation: "show" | "dismiss" | "forget",
  id: string,
): ConfigUpgradeStates => {
  const plan = planTransition(configUpgradeStateTransitions, operation, states[id] ?? "absent", (to) => {
    const { [id]: _previous, ...others } = states;
    return to === "absent" ? others : { ...others, [id]: to };
  });
  switch (plan._tag) {
    case "Keep":
      return states;
    case "Write":
      return plan.value ?? {};
    case "Illegal":
      // Every state is a `from` or `settledIn` of every edge, so the table cannot refuse.
      throw new Error(illegalTransitionMessage("The config upgrade state", operation, plan.verdict));
  }
};

/** One locked write for every id. Returns whether the record changed. */
const write = Effect.fnUntraced(function* (
  appRoot: string,
  operation: "show" | "dismiss" | "forget",
  only?: readonly string[],
) {
  const records = yield* openConfigUpgradeStates;
  return yield* records.mutate((stored) =>
    Effect.sync(() => {
      const { [appRoot]: states = {}, ...others } = stored ?? {};
      const next = (only ?? Object.keys(states)).reduce(
        (current, id) => applyOperation(current, operation, id),
        states,
      );
      if (next === states) return { _tag: "Keep", result: false };
      const value = Object.keys(next).length === 0 ? others : { ...others, [appRoot]: next };
      return Object.keys(value).length === 0
        ? { _tag: "Remove", result: true }
        : { _tag: "Set", value, result: true };
    }),
  );
});

export const configUpgradeStateRemediation = (error: StateStoreError) =>
  error.reason === "lock"
    ? error.remediation
    : storeErrorRemediation(error, "Restore access to config-upgrades.json in your Lando data directory.");

const warnUnavailable = (operation: "read" | "write") => (error: StateStoreError) =>
  publishCommandWarnings([
    {
      code: "LANDO_CONFIG_UPGRADE_STATE_UNAVAILABLE",
      message:
        operation === "read"
          ? "Lando could not read which config upgrades were shown or dismissed, so dismissed ones appear as pending."
          : "Lando could not record which config upgrades it showed, so their notice may repeat.",
      remediation: configUpgradeStateRemediation(error),
      context: { operation },
    },
  ]);

const noStates: ConfigUpgradeStates = {};

export const readConfigUpgradeStates = (appRoot: string) =>
  openConfigUpgradeStates.pipe(
    Effect.flatMap((records) => records.get),
    Effect.map((stored) => stored?.[appRoot] ?? noStates),
    Effect.catchTag("StateStoreError", (error) => Effect.as(warnUnavailable("read")(error), noStates)),
  );

export const markConfigUpgradesShown = (appRoot: string, ids: readonly string[]) =>
  write(appRoot, "show", ids).pipe(
    Effect.asVoid,
    Effect.catchTag("StateStoreError", warnUnavailable("write")),
  );

export const dismissConfigUpgrade = (appRoot: string, id: string) => write(appRoot, "dismiss", [id]);

export const forgetConfigUpgradeStates = (appRoot: string) => write(appRoot, "forget");
