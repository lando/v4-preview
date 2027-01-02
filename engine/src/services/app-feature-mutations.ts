import {
  type AppFeatureMutationLedger,
  type AppFeatureMutationWrite,
  type AppFeatureMutatorRefusal,
  appFeatureUndeclaredMutationError,
} from "@lando/sdk/app-features";
import { AppFeatureCloneError, AppFeatureMutationConflictError } from "@lando/sdk/errors";
import type {
  AppFeatureContext,
  AppFeatureServiceMutators,
  AppFeatureServiceView,
} from "@lando/sdk/services";
import type {
  AppFeatureApplicationInput,
  AppFeatureServiceDraft,
  OrderedAppFeature,
  RecordedClonedService,
} from "./app-feature-types.ts";
import { writeServiceCommand } from "./draft.ts";

const makeMutators = (
  draft: AppFeatureServiceDraft,
  view: AppFeatureServiceView,
  feature: string,
  ledger: AppFeatureMutationLedger,
  writable: boolean,
  recordRefusal: (refusal: AppFeatureMutatorRefusal) => void,
): AppFeatureServiceMutators => {
  // Reading the view stays open so a feature can loop its selection and skip
  // services it only reads; each write method refuses an undeclared target.
  // Refusals are recorded before they throw, so an apply that catches and
  // swallows one still fails planning with it.
  const assertWritable = (): void => {
    if (writable) return;
    const refusal = appFeatureUndeclaredMutationError(feature, draft.serviceName);
    recordRefusal(refusal);
    throw refusal;
  };
  const record = (write: AppFeatureMutationWrite): void => {
    try {
      ledger.record(write);
    } catch (error) {
      if (error instanceof AppFeatureMutationConflictError) recordRefusal(error);
      throw error;
    }
  };
  return {
    service: view,
    addEnv: (name, value) => {
      assertWritable();
      record({ feature, serviceName: draft.serviceName, field: "environment", key: name, value });
      draft.environment[name] = value;
    },
    addExtension: (key, value) => {
      assertWritable();
      record({ feature, serviceName: draft.serviceName, field: "extensions", key, value });
      draft.extensions = { ...draft.extensions, [key]: value };
    },
    addMount: (mount) => {
      assertWritable();
      draft.mounts.push({ ...mount });
    },
    setAppMount: (mount) => {
      assertWritable();
      record({ feature, serviceName: draft.serviceName, field: "appMount", value: mount });
      draft.appMount = { ...mount };
    },
    addBuildStep: (step) => {
      assertWritable();
      draft.buildSteps.push({ ...step });
    },
    addStorage: (storage) => {
      assertWritable();
      draft.storage.push({ ...storage });
    },
    addDependency: (dependency) => {
      assertWritable();
      draft.dependsOn.push({ ...dependency });
    },
    addHostAlias: (alias) => {
      assertWritable();
      draft.hostAliases.push({ ...alias });
    },
    setHealthcheck: (healthcheck) => {
      assertWritable();
      record({ feature, serviceName: draft.serviceName, field: "healthcheck", value: healthcheck });
      draft.healthcheck = { ...healthcheck };
    },
    setReadiness: (readiness) => {
      assertWritable();
      record({ feature, serviceName: draft.serviceName, field: "readiness", value: readiness });
      draft.readiness = { ...readiness };
      draft.readinessSource = "contributed";
    },
    setCerts: (certs) => {
      assertWritable();
      record({ feature, serviceName: draft.serviceName, field: "certs", value: certs });
      draft.certs = { ...certs };
    },
    setEntrypoint: (entrypoint) => {
      assertWritable();
      record({ feature, serviceName: draft.serviceName, field: "entrypoint", value: entrypoint });
      draft.entrypoint = Array.isArray(entrypoint) ? [...entrypoint] : entrypoint;
    },
    setCommand: (command, options) => {
      assertWritable();
      record({
        feature,
        serviceName: draft.serviceName,
        field: "command",
        value: { command, projectUser: options?.projectUser === true },
      });
      writeServiceCommand(draft, command, options);
    },
    setInit: (init) => {
      assertWritable();
      record({ feature, serviceName: draft.serviceName, field: "init", value: init });
      draft.init = draft.normalizedConfig.init ?? init;
    },
    setArtifact: (artifact) => {
      assertWritable();
      record({ feature, serviceName: draft.serviceName, field: "artifact", value: artifact });
      draft.artifact = { ...artifact };
    },
    setUser: (user) => {
      assertWritable();
      record({ feature, serviceName: draft.serviceName, field: "user", value: user });
      draft.user = user;
    },
    setWorkingDirectory: (path) => {
      assertWritable();
      record({ feature, serviceName: draft.serviceName, field: "workingDirectory", value: path });
      draft.workingDirectory = path;
    },
    setDocumentRoot: (path) => {
      assertWritable();
      record({ feature, serviceName: draft.serviceName, field: "documentRoot", value: path });
      draft.documentRoot = path;
    },
  };
};
export const makeAppFeatureContext = (input: {
  readonly feature: OrderedAppFeature;
  readonly composition: AppFeatureApplicationInput;
  readonly config: Readonly<Record<string, unknown>>;
  readonly selectedNames: readonly string[];
  readonly writableNames: readonly string[];
  readonly ledger: AppFeatureMutationLedger;
  readonly clones: RecordedClonedService[];
  readonly viewsByName: ReadonlyMap<string, AppFeatureServiceView>;
}): {
  readonly context: AppFeatureContext;
  /** The first mutator refusal raised during apply, even one apply swallowed. */
  readonly firstRefusal: () => AppFeatureMutatorRefusal | undefined;
} => {
  let firstRefusal: AppFeatureMutatorRefusal | undefined;
  const recordRefusal = (refusal: AppFeatureMutatorRefusal): void => {
    firstRefusal ??= refusal;
  };
  const byName = new Map(input.composition.services.map((service) => [service.serviceName, service]));
  const writableSet = new Set(input.writableNames);
  const selected = input.selectedNames.map((name) => {
    const draft = byName.get(name);
    const view = input.viewsByName.get(name);
    if (draft === undefined || view === undefined)
      throw new AppFeatureMutationConflictError({
        feature: input.feature.id,
        service: name,
        field: "selectedServices",
        message: `Prepared app feature ${input.feature.id} selected missing service ${name}.`,
        remediation: "Preserve every prepared service through app-feature application.",
      });
    const mutators = makeMutators(
      draft,
      view,
      input.feature.definition.id,
      input.ledger,
      writableSet.has(name),
      recordRefusal,
    );
    return { name, view, mutators };
  });
  const selectedByName = new Map(selected.map((entry) => [entry.name, entry.mutators]));
  const mutable = selected.filter((entry) => writableSet.has(entry.name));
  const context: AppFeatureContext = Object.freeze<AppFeatureContext>({
    featureId: input.feature.definition.id,
    appName: input.composition.appName,
    appRoot: input.composition.appRoot,
    config: input.config,
    selected: Object.freeze(selected.map((entry) => entry.view)),
    forEachMutable: (mutate) => {
      for (const entry of mutable) mutate(entry.mutators);
    },
    select: (name) => selectedByName.get(name),
    addClonedService: (request) => {
      // A clone materializes from its parent's completed draft, so the parent
      // need not be writable, but it must be selected: an unselected parent is
      // a draft this feature never read.
      if (!selectedByName.has(request.from)) {
        const refusal = new AppFeatureCloneError({
          feature: input.feature.definition.id,
          service: request.name,
          from: request.from,
          reason: "unselected-parent",
          message: `Cannot clone service ${request.from} to ${request.name}: ${request.from} is not one of the services app feature ${input.feature.definition.id} selected.`,
          remediation: `Widen the selectors of ${input.feature.definition.id} to select ${request.from}, or clone a selected service.`,
        });
        recordRefusal(refusal);
        throw refusal;
      }
      input.clones.push({
        feature: input.feature.definition.id,
        from: request.from,
        name: request.name,
        command: Array.isArray(request.command) ? [...request.command] : request.command,
        ...(request.extraBuildSteps === undefined
          ? {}
          : { extraBuildSteps: request.extraBuildSteps.map((step) => ({ ...step })) }),
        ...(request.user === undefined ? {} : { user: request.user }),
        ...(request.requiresShell === undefined ? {} : { requiresShell: request.requiresShell }),
        ...(request.extraEnv === undefined ? {} : { extraEnv: { ...request.extraEnv } }),
        ...(request.omitConfigKeys === undefined ? {} : { omitConfigKeys: [...request.omitConfigKeys] }),
      });
    },
  });
  return { context, firstRefusal: () => firstRefusal };
};
