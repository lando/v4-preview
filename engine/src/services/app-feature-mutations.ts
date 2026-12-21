import { type AppFeatureMutationLedger, appFeatureServiceView } from "@lando/sdk/app-features";
import { AppFeatureMutationConflictError } from "@lando/sdk/errors";
import type { AppFeatureContext, AppFeatureServiceMutators } from "@lando/sdk/services";
import type {
  AppFeatureApplicationInput,
  AppFeatureServiceDraft,
  OrderedAppFeature,
  RecordedClonedService,
} from "./app-feature-types.ts";
import { writeServiceCommand } from "./draft.ts";

const makeMutators = (
  draft: AppFeatureServiceDraft,
  feature: string,
  ledger: AppFeatureMutationLedger,
): AppFeatureServiceMutators => ({
  service: appFeatureServiceView(draft),
  addEnv: (name, value) => {
    ledger.record({ feature, serviceName: draft.serviceName, field: "environment", key: name, value });
    draft.environment[name] = value;
  },
  addMount: (mount) => {
    draft.mounts.push({ ...mount });
  },
  setAppMount: (mount) => {
    ledger.record({ feature, serviceName: draft.serviceName, field: "appMount", value: mount });
    draft.appMount = { ...mount };
  },
  addBuildStep: (step) => {
    draft.buildSteps.push({ ...step });
  },
  addStorage: (storage) => {
    draft.storage.push({ ...storage });
  },
  addDependency: (dependency) => {
    draft.dependsOn.push({ ...dependency });
  },
  addHostAlias: (alias) => {
    draft.hostAliases.push({ ...alias });
  },
  setHealthcheck: (healthcheck) => {
    ledger.record({ feature, serviceName: draft.serviceName, field: "healthcheck", value: healthcheck });
    draft.healthcheck = { ...healthcheck };
  },
  setReadiness: (readiness) => {
    ledger.record({ feature, serviceName: draft.serviceName, field: "readiness", value: readiness });
    draft.readiness = { ...readiness };
    draft.readinessSource = "contributed";
  },
  setCerts: (certs) => {
    ledger.record({ feature, serviceName: draft.serviceName, field: "certs", value: certs });
    draft.certs = { ...certs };
  },
  setEntrypoint: (entrypoint) => {
    ledger.record({ feature, serviceName: draft.serviceName, field: "entrypoint", value: entrypoint });
    draft.entrypoint = Array.isArray(entrypoint) ? [...entrypoint] : entrypoint;
  },
  setCommand: (command, options) => {
    ledger.record({ feature, serviceName: draft.serviceName, field: "command", value: command });
    writeServiceCommand(draft, command, options);
  },
  setInit: (init) => {
    ledger.record({ feature, serviceName: draft.serviceName, field: "init", value: init });
    draft.init = draft.normalizedConfig.init ?? init;
  },
  setArtifact: (artifact) => {
    ledger.record({ feature, serviceName: draft.serviceName, field: "artifact", value: artifact });
    draft.artifact = { ...artifact };
  },
  setUser: (user) => {
    ledger.record({ feature, serviceName: draft.serviceName, field: "user", value: user });
    draft.user = user;
  },
  setWorkingDirectory: (path) => {
    ledger.record({ feature, serviceName: draft.serviceName, field: "workingDirectory", value: path });
    draft.workingDirectory = path;
  },
  setDocumentRoot: (path) => {
    ledger.record({ feature, serviceName: draft.serviceName, field: "documentRoot", value: path });
    draft.documentRoot = path;
  },
});
export const makeAppFeatureContext = (input: {
  readonly feature: OrderedAppFeature;
  readonly composition: AppFeatureApplicationInput;
  readonly config: Readonly<Record<string, unknown>>;
  readonly selectedNames: readonly string[];
  readonly ledger: AppFeatureMutationLedger;
  readonly clones: RecordedClonedService[];
}): AppFeatureContext => {
  const byName = new Map(input.composition.services.map((service) => [service.serviceName, service]));
  const selected = input.selectedNames.map((name) => {
    const draft = byName.get(name);
    if (draft === undefined)
      throw new AppFeatureMutationConflictError({
        feature: input.feature.id,
        service: name,
        field: "selectedServices",
        message: `Prepared app feature ${input.feature.id} selected missing service ${name}.`,
        remediation: "Preserve every prepared service through app-feature application.",
      });
    return draft;
  });
  const selectedSet = new Set(input.selectedNames);
  return {
    featureId: input.feature.definition.id,
    appName: input.composition.appName,
    appRoot: input.composition.appRoot,
    config: input.config,
    selected: selected.map(appFeatureServiceView),
    forEachSelected: (mutate) => {
      for (const draft of selected) mutate(makeMutators(draft, input.feature.definition.id, input.ledger));
    },
    select: (name) => {
      if (!selectedSet.has(name)) return undefined;
      const draft = byName.get(name);
      return draft === undefined ? undefined : makeMutators(draft, input.feature.definition.id, input.ledger);
    },
    addClonedService: (request) => {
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
  };
};
