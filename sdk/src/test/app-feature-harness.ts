import {
  type AppFeatureMutatorRefusal,
  appFeatureServiceView,
  appFeatureUndeclaredMutationError,
  freezeAppFeatureValue,
  makeAppFeatureMutationLedger,
} from "../app-features/index.ts";
import { canonicalJson } from "../digest/index.ts";
import type { AppFeatureMutationConflictError } from "../errors/index.ts";
import type { DatabaseConnection, ServiceConfig } from "../schema/index.ts";
import type {
  AppFeatureContext,
  AppFeatureDefinition,
  AppFeatureServiceMutators,
  AppFeatureServiceView,
  ClonedServiceRequest,
} from "../services/index.ts";
import { providerCapabilityReads } from "./_shared.ts";

/** A resolved service draft the app-feature contract evaluates selectors against. */
export interface AppFeatureContractService {
  readonly serviceName: string;
  readonly serviceType: string;
  readonly base?: "l337" | "lando";
  readonly framework?: string;
  readonly primary?: boolean;
  readonly featureIds?: ReadonlyArray<string>;
  /** Extra resolved-config fields a feature may read, merged over `{ type: serviceType }`. */
  readonly normalizedConfig?: ServiceConfig;
  /** Immutable service-type resolution facts, as planning carries them. */
  readonly resolutionMetadata?: AppFeatureServiceView["resolutionMetadata"];
  readonly connection?: DatabaseConnection;
}

/**
 * What an app feature does with the seeded services:
 * - `contributes`: activation and selection match, and apply mutates a selected draft, queues a
 *   clone, or the feature declares an endpoint.
 * - `inactive`: activation matches no seeded service, so planning never applies the feature.
 * - `active-no-op`: activation and selection match, but the feature contributes nothing.
 */
export type AppFeatureContractOutcome = "contributes" | "inactive" | "active-no-op";

/** An invalid authored input an app feature must reject with a field- or service-attributed error. */
export interface AppFeatureContractRejection {
  readonly label: string;
  readonly services: ReadonlyArray<AppFeatureContractService>;
  readonly config?: Readonly<Record<string, unknown>>;
  readonly env?: Readonly<Record<string, string>>;
  readonly expectedPath?: ReadonlyArray<string | number>;
}

/** Input the app-feature contract uses to execute a single app feature. */
export interface AppFeatureContractHarness {
  readonly feature: AppFeatureDefinition;
  readonly services: ReadonlyArray<AppFeatureContractService>;
  /** Defaults to `contributes`. */
  readonly outcome?: AppFeatureContractOutcome;
  readonly appName?: string;
  readonly appRoot?: string;
  /** Feature configuration, exposed to the feature as its `vars` scope. */
  readonly config?: Readonly<Record<string, unknown>>;
  /** Selector environment snapshot; planning's `fromConfig` scope reads only this. Defaults to empty. */
  readonly env?: Readonly<Record<string, string>>;
  /** Receives the clone requests `apply` recorded, after the replay assertions pass. */
  readonly onRecordedClones?: (clones: ReadonlyArray<ClonedServiceRequest>) => void;
  /** Invalid authored inputs that must fail with an attributed `ServiceFeatureError`, never bare `appFeatures`. */
  readonly rejectedCases?: ReadonlyArray<AppFeatureContractRejection>;
}

/** The public app-feature view planning hands selectors and `apply`. */
export const appFeatureServiceViews = (
  services: ReadonlyArray<AppFeatureContractService>,
): ReadonlyArray<AppFeatureServiceView> =>
  services.map((service) =>
    appFeatureServiceView({
      serviceName: service.serviceName,
      serviceType: service.serviceType,
      base: service.base ?? "lando",
      framework: service.framework,
      primary: service.primary ?? false,
      featureIds: service.featureIds ?? [],
      normalizedConfig: { type: service.serviceType, ...service.normalizedConfig },
      resolutionMetadata: service.resolutionMetadata,
      connection: service.connection,
    }),
  );

type AppFeatureMutatorName = Exclude<keyof AppFeatureServiceMutators, "service">;

/** One mutator call `apply` made, in order, with its arguments snapshotted at call time. */
interface RecordedAppFeatureMutation {
  readonly serviceName: string;
  readonly mutator: AppFeatureMutatorName;
  /** Canonical JSON of the arguments as passed, so a reused mutable value cannot drift the comparison. */
  readonly args: string;
}

/**
 * A recording `AppFeatureContext` over the seeded views. Every mutator call is
 * logged, and the shared conflict ledger decides whether a repeated write
 * diverges from the value already recorded for the same field.
 */
export const makeRecordingAppFeatureContext = (input: {
  readonly harness: AppFeatureContractHarness;
  readonly services: ReadonlyArray<AppFeatureServiceView>;
  readonly selectedNames: readonly string[];
  readonly writableNames: readonly string[];
}) => {
  const ledger = makeAppFeatureMutationLedger();
  const conflicts: Array<AppFeatureMutationConflictError> = [];
  const log: Array<RecordedAppFeatureMutation> = [];
  const clones: Array<ClonedServiceRequest> = [];
  const forbiddenReads = new Set<string>();

  const writableSet = new Set(input.writableNames);
  // Recorded before the throw, so an apply that catches and swallows a
  // refusal still fails the contract, as it fails planning.
  let firstRefusal: AppFeatureMutatorRefusal | undefined;
  const record = (call: {
    readonly service: AppFeatureServiceView;
    readonly mutator: AppFeatureMutatorName;
    readonly args: ReadonlyArray<unknown>;
    readonly write?: { readonly field: string; readonly key?: string; readonly value: unknown };
  }): void => {
    if (!writableSet.has(call.service.serviceName)) {
      const refusal = appFeatureUndeclaredMutationError(input.harness.feature.id, call.service.serviceName);
      firstRefusal ??= refusal;
      throw refusal;
    }
    log.push({
      serviceName: call.service.serviceName,
      mutator: call.mutator,
      args: canonicalJson(call.args),
    });
    if (call.write === undefined) return;
    const write = {
      feature: input.harness.feature.id,
      serviceName: call.service.serviceName,
      field: call.write.field,
      ...(call.write.key === undefined ? {} : { key: call.write.key }),
      value: call.write.value,
    };
    const conflict = ledger.conflict(write);
    if (conflict === undefined) ledger.record(write);
    else {
      firstRefusal ??= conflict;
      conflicts.push(conflict);
    }
  };

  const makeMutators = (view: AppFeatureServiceView): AppFeatureServiceMutators => ({
    service: view,
    addEnv: (name, value) =>
      record({
        service: view,
        mutator: "addEnv",
        args: [name, value],
        write: { field: "environment", key: name, value },
      }),
    addExtension: (key, value) =>
      record({
        service: view,
        mutator: "addExtension",
        args: [key, value],
        write: { field: "extensions", key, value },
      }),
    addMount: (mount) => record({ service: view, mutator: "addMount", args: [mount] }),
    setAppMount: (mount) =>
      record({
        service: view,
        mutator: "setAppMount",
        args: [mount],
        write: { field: "appMount", value: mount },
      }),
    addBuildStep: (step) => record({ service: view, mutator: "addBuildStep", args: [step] }),
    addStorage: (storage) => record({ service: view, mutator: "addStorage", args: [storage] }),
    addDependency: (dependency) => record({ service: view, mutator: "addDependency", args: [dependency] }),
    addHostAlias: (alias) => record({ service: view, mutator: "addHostAlias", args: [alias] }),
    setHealthcheck: (healthcheck) =>
      record({
        service: view,
        mutator: "setHealthcheck",
        args: [healthcheck],
        write: { field: "healthcheck", value: healthcheck },
      }),
    setReadiness: (readiness) =>
      record({
        service: view,
        mutator: "setReadiness",
        args: [readiness],
        write: { field: "readiness", value: readiness },
      }),
    setCerts: (certs) =>
      record({
        service: view,
        mutator: "setCerts",
        args: [certs],
        write: { field: "certs", value: certs },
      }),
    setEntrypoint: (entrypoint) =>
      record({
        service: view,
        mutator: "setEntrypoint",
        args: [entrypoint],
        write: { field: "entrypoint", value: entrypoint },
      }),
    setCommand: (command, options) =>
      record({
        service: view,
        mutator: "setCommand",
        args: [command, options],
        write: { field: "command", value: { command, projectUser: options?.projectUser === true } },
      }),
    setInit: (init) =>
      record({ service: view, mutator: "setInit", args: [init], write: { field: "init", value: init } }),
    setArtifact: (artifact) =>
      record({
        service: view,
        mutator: "setArtifact",
        args: [artifact],
        write: { field: "artifact", value: artifact },
      }),
    setUser: (user) =>
      record({ service: view, mutator: "setUser", args: [user], write: { field: "user", value: user } }),
    setWorkingDirectory: (path) =>
      record({
        service: view,
        mutator: "setWorkingDirectory",
        args: [path],
        write: { field: "workingDirectory", value: path },
      }),
    setDocumentRoot: (path) =>
      record({
        service: view,
        mutator: "setDocumentRoot",
        args: [path],
        write: { field: "documentRoot", value: path },
      }),
  });

  const selectedSet = new Set(input.selectedNames);
  const selected = input.services
    .filter((view) => selectedSet.has(view.serviceName))
    .map((view) => ({ view, mutators: makeMutators(view) }));
  const mutable = selected.filter((entry) => writableSet.has(entry.view.serviceName));

  const context: AppFeatureContext = Object.freeze<AppFeatureContext>({
    featureId: input.harness.feature.id,
    appName: input.harness.appName ?? "myapp",
    appRoot: input.harness.appRoot ?? "/srv/apps/myapp",
    config: freezeAppFeatureValue(input.harness.config ?? {}),
    selected: Object.freeze(selected.map((entry) => entry.view)),
    forEachMutable: (mutate) => {
      for (const entry of mutable) mutate(entry.mutators);
    },
    select: (name) => selected.find((entry) => entry.view.serviceName === name)?.mutators,
    addClonedService: (request) => {
      clones.push({
        ...request,
        command: Array.isArray(request.command) ? [...request.command] : request.command,
        ...(request.extraBuildSteps === undefined
          ? {}
          : { extraBuildSteps: request.extraBuildSteps.map((step) => ({ ...step })) }),
        ...(request.extraEnv === undefined ? {} : { extraEnv: { ...request.extraEnv } }),
        ...(request.omitConfigKeys === undefined ? {} : { omitConfigKeys: [...request.omitConfigKeys] }),
      });
    },
  });

  const proxiedContext = new Proxy(context, {
    get(target, property, receiver) {
      if (typeof property === "string" && providerCapabilityReads.has(property)) forbiddenReads.add(property);
      return Reflect.get(target, property, receiver);
    },
  });

  return {
    context: proxiedContext,
    conflicts,
    log,
    clones,
    forbiddenReads,
    firstRefusal: () => firstRefusal,
  };
};
