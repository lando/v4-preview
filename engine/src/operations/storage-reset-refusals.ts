import { ServiceStorageResetError } from "@lando/sdk/errors";
import type { AppPlanBase, ServiceName } from "@lando/sdk/schema";
import { shellArg } from "../services/shell-quote.ts";
import type { KeptStore } from "./storage-reset-planned.ts";

// Refusals a storage reset can raise before it stops, removes, or deletes anything. Each names
// what was refused and what the caller can do instead.

const list = (names: Iterable<string>): string => [...names].join(", ");
const storageListHint = "Run `lando storage:list` to see each service's storage.";

const refuse = (
  plan: AppPlanBase,
  input: {
    readonly reason: ServiceStorageResetError["reason"];
    readonly message: string;
    readonly remediation: string;
    readonly service?: string;
    readonly store?: string;
    readonly target?: string;
    readonly stores?: ReadonlyArray<string>;
    readonly holders?: ReadonlyArray<string>;
  },
): ServiceStorageResetError =>
  new ServiceStorageResetError({
    app: plan.name,
    reason: input.reason,
    ...(input.service === undefined ? {} : { service: input.service }),
    ...(input.store === undefined ? {} : { store: input.store }),
    ...(input.target === undefined ? {} : { target: input.target }),
    ...(input.stores === undefined ? {} : { stores: input.stores }),
    ...(input.holders === undefined ? {} : { holders: input.holders }),
    message: input.message,
    remediation: input.remediation,
  });

/** The caller's request is not a valid `StorageResetRequest`; nothing was selected or touched. */
export const invalidRequest = (plan: AppPlanBase, detail: string): ServiceStorageResetError =>
  refuse(plan, {
    reason: "invalid-request",
    message: `The storage reset request is not valid: ${detail}. Nothing was deleted.`,
    remediation:
      'Run `lando storage:reset -s <service>` with `--path <path>` for a specific mount, or pass `app.storage.reset` a scope of `{ kind: "service" }` or `{ kind: "targets", targets: ["/path"] }`.',
  });

export const selectionRequired = (plan: AppPlanBase): ServiceStorageResetError =>
  refuse(plan, {
    reason: "selection-required",
    message: "A storage reset needs at least one named service.",
    remediation: `Name a service with \`lando storage:reset -s <service>\`, or run \`lando destroy --volumes\` to delete every volume of the app. ${storageListHint}`,
  });

export const nothingToReset = (
  plan: AppPlanBase,
  services: ReadonlyArray<ServiceName>,
  kept: ReadonlyArray<KeptStore>,
): ServiceStorageResetError => {
  const names = list(services.map(String));
  const keptStores = list(new Set(kept.map((entry) => entry.store.name)));
  return refuse(plan, {
    reason: "nothing-to-reset",
    message:
      kept.length === 0
        ? `No storage of ${names} can be reset: those services mount no data volume.`
        : `No storage of ${names} can be reset: every volume they mount is kept (${keptStores}).`,
    remediation: `Name a service that owns a data volume, or use \`lando storage:reset -s <service> --path <path>\` to reset a volume another service also mounts. ${storageListHint}`,
  });
};

export const notResettable = (
  plan: AppPlanBase,
  input: {
    readonly description: string;
    readonly target: string;
    readonly service?: string;
    readonly store?: string;
  },
): ServiceStorageResetError =>
  refuse(plan, {
    reason: "target-not-resettable",
    target: input.target,
    ...(input.service === undefined ? {} : { service: input.service }),
    ...(input.store === undefined ? {} : { store: input.store }),
    message:
      input.service === undefined
        ? input.description
        : `The mount at ${input.target} in ${input.service} is ${input.description}; only a whole data-volume mount can be reset.`,
    remediation: "Use `lando storage:reset -s <service> --path <path>` with a whole data-volume mount.",
  });

export const notMounted = (
  plan: AppPlanBase,
  input: {
    readonly target: string;
    readonly services: ReadonlyArray<ServiceName>;
    readonly targets: ReadonlyArray<string>;
    readonly covering?: { readonly service: ServiceName; readonly target: string } | undefined;
  },
): ServiceStorageResetError => {
  const names = list(input.services.map(String));
  const targets = input.targets.length === 0 ? "" : ` Volume targets of ${names}: ${list(input.targets)}.`;
  return refuse(plan, {
    reason: "target-not-mounted",
    target: input.target,
    message:
      `No volume of ${names} is mounted at ${input.target}.` +
      (input.covering === undefined
        ? ""
        : ` That path is inside the volume mounted at ${input.covering.target} by ${input.covering.service}, which must be reset as a whole.`) +
      targets,
    remediation: `${
      input.covering !== undefined
        ? `Use \`lando storage:reset -s ${shellArg(input.covering.service)} --path ${shellArg(input.covering.target)}\` to reset that whole volume.`
        : input.targets.length > 0
          ? `Use \`lando storage:reset ${input.services.map((service) => `-s ${shellArg(service)}`).join(" ")} --path <path>\` with one of: ${list(input.targets.map((target) => shellArg(target)))}.`
          : "Add a data volume to a named service before resetting it."
    } ${storageListHint}`,
  });
};

/** The approved selection and the one admission recomputed differ; nothing was deleted. */
export const selectionChanged = (
  plan: AppPlanBase,
  selection: {
    readonly stores: ReadonlyArray<string>;
    readonly holders: ReadonlyArray<string>;
  },
): ServiceStorageResetError =>
  refuse(plan, {
    reason: "selection-changed",
    stores: selection.stores,
    holders: selection.holders,
    message: `The reset selection changed while it was being confirmed. Current volumes: ${list(selection.stores) || "none"}. Current holder services: ${list(selection.holders) || "none"}. Nothing was deleted.`,
    remediation:
      "Review the current app configuration and inspect the complete disclosure before confirming a new reset.",
  });

export const unprovenVolume = (
  plan: AppPlanBase,
  input: {
    readonly store: string;
    readonly service?: string;
    readonly target?: string;
    readonly detail: string;
  },
): ServiceStorageResetError =>
  refuse(plan, {
    reason: "unproven-volume",
    store: input.store,
    ...(input.service === undefined ? {} : { service: input.service }),
    ...(input.target === undefined ? {} : { target: input.target }),
    message: `Volume ${input.store} cannot be proven to be this app's store for this plan: ${input.detail}. Nothing was deleted.`,
    remediation:
      "Inspect that volume with your container runtime; remove it only if it is a leftover of another app. A reset never deletes a volume it cannot prove belongs to this app.",
  });

/** A container outside the relaunch holds, or may hold, a store the reset deletes. */
export const unexpectedHolder = (
  plan: AppPlanBase,
  selection: {
    readonly stores: ReadonlyArray<string>;
    readonly holders: ReadonlyArray<string>;
    readonly confirmed: boolean;
    readonly foreign: ReadonlySet<string>;
    readonly service: ReadonlySet<string>;
    readonly helper: ReadonlySet<string>;
  },
): ServiceStorageResetError => {
  const one = selection.holders.length === 1;
  return refuse(plan, {
    reason: "unexpected-holder",
    stores: selection.stores,
    holders: selection.holders,
    message: `${list(selection.holders)} ${selection.confirmed ? (one ? "still mounts" : "still mount") : "may still be using"} ${list(selection.stores)} and ${one ? "is" : "are"} not approved for removal by this reset. Nothing was deleted.`,
    remediation: [
      ...(selection.foreign.size === 0
        ? []
        : [
            `Remove ${list(selection.foreign)} with your container runtime. Stopping a container alone does not release its mounts.`,
          ]),
      ...(selection.service.size === 0
        ? []
        : [
            "Run `lando start` to reconcile this app's containers before resetting storage. If the holder is intentional, update the Landofile to describe its mount and approve a new reset preview.",
          ]),
      ...(selection.helper.size === 0
        ? []
        : [
            `Wait for the Lando data operation using ${list(selection.helper)} to finish. If it still blocks the reset, run \`lando doctor\` to check the container runtime.`,
          ]),
    ].join(" "),
  });
};
