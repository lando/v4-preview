import { exactSecretReference } from "@lando/landofile/secret-reference";
import { type PlannedSecrets, containerRedaction, plannedSecrets } from "@lando/redaction/container-values";
import { RedactionService } from "@lando/redaction/service";
import { SecretReferenceInvalidError } from "@lando/sdk/errors";
import type { AppPlanBase } from "@lando/sdk/schema";
import {
  type AppSelector,
  type ContainerSecrets,
  PathsService,
  type ProviderError,
  type RuntimeProviderShape,
} from "@lando/sdk/services";
import { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { Effect, Option } from "effect";
import { registerPlanRedaction } from "../services/plan-redaction.ts";
import { isOwnerOnlyRecordFile } from "../subsystems/detached-worker/state-file.ts";
import { readWorkerRecordAt, workerStatePath } from "../subsystems/host-proxy/worker-state-file.ts";
import { sshAgentSessionPaths } from "../subsystems/ssh-agent/session.ts";
import { readAgentRelayWorkerRecord } from "../subsystems/ssh-agent/worker-state.ts";
import type { OutputOrigin } from "./output-policy.ts";

const isExactReference = (value: string): boolean => {
  const reference = exactSecretReference(value);
  return reference !== undefined && !(reference instanceof SecretReferenceInvalidError);
};

const NOTHING_PLANNED = plannedSecrets([]);

/** What the plans say about each service's secrets; a service without any is left out. */
const plannedByService = (plans: ReadonlyArray<AppPlanBase>): ReadonlyMap<string, PlannedSecrets> => {
  const services = Map.groupBy(
    plans.flatMap((plan) => Object.values(plan.services)),
    ({ name }) => String(name),
  );
  return new Map(
    [...services]
      .map(([name, planned]) => [name, plannedSecrets(planned, isExactReference)] as const)
      .filter(([, { variables, files }]) => variables.size > 0 || files.size > 0),
  );
};

/**
 * Reads the containers that hold what this output can print. Every container whose labels name a
 * secret is read anyway. When a container's own output is shown, the ones asked for here must be
 * readable, or nothing is shown.
 */
const readContainers = (
  provider: RuntimeProviderShape,
  target: AppSelector,
  origin: OutputOrigin,
  planned: ReadonlyArray<string>,
): Effect.Effect<ReadonlyArray<ContainerSecrets>, ProviderError> => {
  switch (origin.kind) {
    case "container":
      return provider.readContainerSecrets(target, {
        services: [...new Set([...origin.services, ...planned])],
        containerIds: origin.containerIds,
      });
    case "one-off":
    case "build":
      // Both print what they are given, which is registered as it is resolved. Another container's secrets
      // can reach a one-off only through a shared volume or directory, and a build not at all. So nothing
      // that cannot be read stops them: the start that replaces a broken container can be waiting for them.
      return origin.kind === "build" && planned.length === 0
        ? Effect.succeed([])
        : provider
            .readContainerSecrets(target, { services: planned, bestEffort: true })
            .pipe(Effect.orElseSucceed(() => []));
    default:
      return origin satisfies never;
  }
};

export const registerProviderOutput = Effect.fnUntraced(function* (input: {
  readonly target: AppSelector;
  readonly provider: RuntimeProviderShape;
  readonly appliedPlans: ReadonlyArray<AppPlanBase>;
  readonly origin: OutputOrigin;
}) {
  const { target, provider, origin } = input;
  const redaction = yield* RedactionService;
  const register = redaction.registerValues;
  const plans = [
    ...(target.plan === undefined ? [] : [target.plan]),
    ...input.appliedPlans.filter((plan) => plan.id === target.app),
  ];
  const plannedLiterals = new Set<string>();
  for (const plan of plans) {
    const { wholeToken, publicValues } = yield* registerPlanRedaction(plan);
    for (const value of [...wholeToken, ...publicValues]) plannedLiterals.add(value);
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
  const planned = plannedByService(plans);
  const [plan] = plans;
  const containers = yield* readContainers(
    provider,
    { app: target.app, ...(plan === undefined ? {} : { plan }) },
    origin,
    [...planned.keys()],
  );
  for (const container of containers) {
    const own = containerRedaction(
      container,
      planned.get(container.service) ?? NOTHING_PLANNED,
      plannedLiterals,
    );
    yield* register(own.substring);
    yield* register(own.wholeToken, { match: "whole-token" });
  }
});
