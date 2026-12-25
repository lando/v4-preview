import { exactSecretReference } from "@lando/landofile/secret-reference";
import {
  type SecretFileRedaction,
  boundTextRedaction,
  secretFileRedaction,
} from "@lando/redaction/delivered-secrets";
import { RedactionService } from "@lando/redaction/service";
import { SecretReferenceInvalidError } from "@lando/sdk/errors";
import type { AppPlanBase, PortablePath, SecretFilePlan } from "@lando/sdk/schema";
import { HOST_PROXY_CREDENTIAL_ENV_NAMES } from "@lando/sdk/secrets";
import {
  type AppEnvironmentValue,
  type AppSelector,
  type LogTarget,
  PathsService,
  type RuntimeProviderShape,
} from "@lando/sdk/services";
import { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { Effect, Option, Redacted } from "effect";
import { registerPlanRedaction } from "../services/plan-redaction.ts";
import { isOwnerOnlyRecordFile } from "../subsystems/detached-worker/state-file.ts";
import { serviceHasHostProxyFeature } from "../subsystems/host-proxy/worker-service-plan.ts";
import { readWorkerRecordAt, workerStatePath } from "../subsystems/host-proxy/worker-state-file.ts";
import { sshAgentSessionPaths } from "../subsystems/ssh-agent/session.ts";
import { readAgentRelayWorkerRecord } from "../subsystems/ssh-agent/worker-state.ts";
import type { OutputOrigin } from "./output-policy.ts";

export const appOutputEnvironmentNames = (
  plans: ReadonlyArray<AppPlanBase>,
): Readonly<Record<string, ReadonlyArray<string>>> => {
  const names = new Map<string, Set<string>>();
  for (const plan of plans) {
    for (const service of Object.values(plan.services)) {
      const keys = names.get(service.name) ?? new Set<string>();
      for (const [key, value] of Object.entries(service.environment)) {
        if (typeof value !== "string") {
          if (value._tag === "SecretRef" || value._tag === "BoundText") keys.add(key);
          continue;
        }
        const reference = exactSecretReference(value);
        if (reference !== undefined && !(reference instanceof SecretReferenceInvalidError)) keys.add(key);
      }
      if (serviceHasHostProxyFeature(service)) {
        for (const key of HOST_PROXY_CREDENTIAL_ENV_NAMES) keys.add(key);
      }
      names.set(service.name, keys);
    }
  }
  return Object.fromEntries([...names].map(([service, keys]) => [service, [...keys]]));
};

/** What to mask of a value the plan composed, so output that prints one secret part alone is masked too. */
const composedSecrets = (
  plans: ReadonlyArray<AppPlanBase>,
  variable: AppEnvironmentValue["variable"],
  text: string,
): ReadonlyArray<SecretFileRedaction> =>
  variable === undefined
    ? []
    : plans.flatMap((plan) => {
        const service = Object.values(plan.services).find(({ name }) => name === variable.service);
        const planned = service?.environment[variable.name];
        return typeof planned === "object" && planned._tag === "BoundText"
          ? [boundTextRedaction(planned.parts, text)]
          : [];
      });

const registerDelivered = Effect.fnUntraced(function* ({ substring, wholeToken }: SecretFileRedaction) {
  const redaction = yield* RedactionService;
  yield* redaction.registerValues(substring);
  yield* redaction.registerValues(wholeToken, { match: "whole-token" });
});

/** Reads planned secret files back from the app's containers; no secret source has to be available. */
const registerSecretFiles = Effect.fnUntraced(function* (
  app: AppSelector["app"],
  provider: RuntimeProviderShape,
  plans: ReadonlyArray<AppPlanBase>,
  origin: OutputOrigin,
) {
  const planned = new Map<string, Map<PortablePath, SecretFilePlan[]>>();
  for (const plan of plans)
    for (const service of Object.values(plan.services))
      for (const file of service.secretFiles ?? []) {
        const targets = planned.get(service.name) ?? new Map<PortablePath, SecretFilePlan[]>();
        targets.set(file.target, [...(targets.get(file.target) ?? []), file]);
        planned.set(service.name, targets);
      }
  if (planned.size === 0 || provider.readSecretFiles === undefined) return;
  const targetsOf = [...planned].map(([service, targets]) => [service, [...targets.keys()]] as const);
  const read = provider.readSecretFiles({ app }, Object.fromEntries(targetsOf));
  // A build can't print what a container holds. One the engine can't open must not stop the build
  // that replaces it, so the others are then read one service at a time.
  const files = yield* origin === "container"
    ? read
    : read.pipe(
        Effect.catch(() =>
          Effect.forEach(targetsOf, (entry) =>
            (provider.readSecretFiles?.({ app }, Object.fromEntries([entry])) ?? Effect.succeed([])).pipe(
              Effect.orElseSucceed(() => []),
            ),
          ).pipe(Effect.map((read) => read.flat())),
        ),
      );
  for (const { service, target, content } of files)
    for (const { source } of planned.get(service)?.get(target) ?? [])
      yield* registerDelivered(secretFileRedaction(source, Redacted.value(content)));
});

export const registerProviderOutput = Effect.fnUntraced(function* (input: {
  readonly target: AppSelector & Pick<LogTarget, "containerId">;
  readonly provider: RuntimeProviderShape;
  readonly appliedPlans: ReadonlyArray<AppPlanBase>;
  readonly origin?: OutputOrigin;
}) {
  const { target, provider } = input;
  const redaction = yield* RedactionService;
  const register = redaction.registerValues;
  const plans = [
    ...(target.plan === undefined ? [] : [target.plan]),
    ...input.appliedPlans.filter((plan) => plan.id === target.app),
  ];
  const knownLiterals = new Set<string>();
  for (const plan of plans) {
    const { wholeToken, publicValues } = yield* registerPlanRedaction(plan);
    for (const value of [...wholeToken, ...publicValues]) knownLiterals.add(value);
  }
  const paths = yield* Effect.serviceOption(PathsService);
  const access = yield* Effect.serviceOption(PrivateFileAccessService);
  if (Option.isSome(paths) && Option.isSome(access)) {
    const roots = paths.value.roots;
    const privateFileAccess = access.value;
    for (const root of new Set(plans.map((plan) => plan.root))) {
      const app = { id: target.app, root };
      const path = workerStatePath(app, roots);
      if (yield* isOwnerOnlyRecordFile(path, privateFileAccess)) {
        const record = yield* readWorkerRecordAt(path);
        if (
          record !== undefined &&
          record.appId === app.id &&
          record.appRoot === app.root &&
          record.providerId === provider.id
        ) {
          yield* register([record.sessionId, record.token, record.controlToken]);
        }
      }
      for (const kind of ["ssh", "gpg"] as const) {
        const path = sshAgentSessionPaths(app, roots, kind).recordPath;
        if (!(yield* isOwnerOnlyRecordFile(path, privateFileAccess))) continue;
        const record = yield* readAgentRelayWorkerRecord(app, { paths: roots, kind, privateFileAccess }).pipe(
          Effect.catchTag("SshAgentTransportError", () => Effect.succeed(undefined)),
        );
        if (
          record !== undefined &&
          record.appId === app.id &&
          record.appRoot === app.root &&
          record.kind === kind
        ) {
          yield* register([record.controlToken]);
        }
      }
    }
  }
  const secrets = yield* provider.readAppEnvironment({ app: target.app }, appOutputEnvironmentNames(plans));
  yield* register(secrets.map(({ value }) => Redacted.value(value)));
  for (const { variable, value } of secrets)
    for (const composed of composedSecrets(plans, variable, Redacted.value(value)))
      yield* registerDelivered(composed);
  yield* registerSecretFiles(target.app, provider, plans, input.origin ?? "container");
  // No plan may describe a container read by id, so it also names its own secrets.
  if (target.containerId === undefined) return;
  const own = yield* provider.readAppEnvironment(
    { app: target.app, containerId: target.containerId, knownLiterals },
    {},
  );
  yield* register(own.map(({ value }) => Redacted.value(value)));
  const files = yield* provider.readSecretFiles?.({ app: target.app, containerId: target.containerId }, {}) ??
    Effect.succeed([]);
  for (const { content } of files)
    yield* registerDelivered(secretFileRedaction(undefined, Redacted.value(content)));
});
