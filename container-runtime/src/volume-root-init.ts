import { randomUUID } from "node:crypto";
import { redactProviderError } from "@lando/redaction/provider-error";
import { mapFailures } from "@lando/sdk/command-result";
import { sha256Hex } from "@lando/sdk/digest";
import { ProviderInternalError, ProviderUnavailableError } from "@lando/sdk/errors";
import {
  type AppPlanBase,
  BUILD_PREPARE_JOB_EXTENSION_KEY,
  BuildPrepareJob,
  CLONED_SERVICE_PROVENANCE_KEY,
  DEPENDENCY_ENVIRONMENT_EXTENSION_KEY,
  DependencyEnvironmentJob,
  type ServicePlan,
  type VolumeIdentity,
  type VolumeMountPlan,
  type VolumeRootInitialization,
  mountTargetCovers,
  planDataId,
} from "@lando/sdk/schema";
import type { Redactor } from "@lando/sdk/secrets";
import { type ProviderError, type RuntimeProviderShape, StateStore } from "@lando/sdk/services";
import { storeErrorRemediation } from "@lando/state-store";
import {
  readVolumeInitialization,
  volumeInitialization,
  volumeNeedsRootInitialization,
  volumeRootSettleDeferred,
} from "@lando/state-store/volume-initialization";
import { Effect, Option, Schema, Stream } from "effect";
import { boundedDiagnostic } from "./completion-diagnostic.ts";
import { CONTAINER_HELPER_TARGET, containerHelperDelivery } from "./container-helper.ts";
import { removeRuntimeContainer } from "./container-removal.ts";
import { withContainerSysctls } from "./container-sysctls.ts";
import type { LifecycleDialect } from "./dialect.ts";
import type { EngineHttpApi, EngineHttpRequest, ProviderErrorContext } from "./engine-api.ts";
import { encodeEngineFilters } from "./engine-json.ts";
import { ephemeralDataHelperLabels } from "./ephemeral-data-helpers.ts";
import type { ExecSupervisionOptions } from "./exec-supervision.ts";
import { helperOwnerIdentityFor, registerActiveHelper, releaseActiveHelper } from "./helper-owner.ts";
import { validateDockerfileUser } from "./image-build-user.ts";
import { type ImageConfig, inspectImageConfig } from "./image-config.ts";
import { requiresLongMountSyntax } from "./mount-syntax.ts";
import { serviceProjectUserMapping } from "./project-user-realization.ts";
import { redactDetails, withApiReason } from "./redact.ts";
import { createUser } from "./service-create-lowering.ts";
import { decodeLogStream } from "./streams.ts";
import { locateVolume as locateVolumeOnApi } from "./volume-observation.ts";
import { waitNativeContainer } from "./wait-for-exit.ts";

const INIT_VOLUME_ROOTS_SUBCOMMAND = "init-volume-roots";
const INIT_VOLUME_ROOTS_SETTLE_EXIT_CODE = 10;
const INIT_VOLUME_ROOTS_INDECISIVE_EXIT_CODE = 11;
const EACH_WRITER_MODE = "1777";
const EACH_WRITER_USER = "0:0";

type HelperTargetSpec =
  | {
      readonly path: string;
      readonly user: string;
      readonly mode: string;
      readonly recursive: boolean;
      readonly mountParents?: ReadonlyArray<string>;
      /** Libpod-only per-run marker that clears Podman's NeedsChown on empty volumes via a second start pass. */
      readonly settleMarker?: string;
    }
  | {
      readonly path: string;
      /** Clear Podman's NeedsChown on an empty shared volume, keeping the owner and mode Podman gave it. */
      readonly settleOnly: true;
      /** Leave the volume untouched when its root is root's alone, so another mounting service can decide. */
      readonly decisiveOnly: boolean;
      readonly settleMarker?: string;
    };

const settleMarkerFor = (
  dialect: LifecycleDialect,
  identity: VolumeIdentity,
  runNonce: string,
): string | undefined =>
  dialect.engine === "libpod"
    ? `.lando-volinit-${sha256Hex(identity.generation).slice(0, 12)}-${runNonce}`
    : undefined;

interface PendingVolumeWork {
  readonly store: AppPlanBase["stores"][number];
  readonly identity: VolumeIdentity;
  readonly service: ServicePlan;
  readonly target: string;
  readonly helperTarget: HelperTargetSpec;
  readonly usernsMode: string | undefined;
}

interface HelperBatch {
  readonly imageRef: string;
  /** Helper process user; Podman gives a root the image lacks to this user. Defaults to root. */
  readonly user?: string;
  readonly service: ServicePlan;
  readonly usernsMode: string | undefined;
  readonly items: Array<PendingVolumeWork>;
}

export interface VolumeRootInitOptions {
  readonly plan: AppPlanBase;
  readonly stores: ReadonlyArray<AppPlanBase["stores"][number]>;
  readonly services?: ReadonlyArray<ServicePlan>;
  /** The whole app when `plan` is a selection of it; defaults to `plan`. */
  readonly fullPlan?: AppPlanBase;
  readonly api: EngineHttpApi;
  readonly ctx: ProviderErrorContext;
  readonly dialect: LifecycleDialect;
  readonly endpointNamespace?: string;
  readonly locateVolume?: RuntimeProviderShape["locateVolume"];
  readonly resolveContainerHelper?: ExecSupervisionOptions["resolveContainerHelper"];
  readonly helperTarget?: ExecSupervisionOptions["helperTarget"];
  readonly ensureImage?: (input: {
    readonly service: ServicePlan;
    readonly ref: string;
    readonly force: boolean;
  }) => Effect.Effect<string | undefined, ProviderError>;
  /** Each service whose image is ensured, with the id it resolved to when the engine reported one. */
  readonly ensuredImages?: Map<string, string | undefined>;
  readonly redactor: Redactor;
  readonly signal?: AbortSignal;
}

const wrapStoreFailure = (providerId: string, message: string) =>
  mapFailures(
    (cause: unknown) =>
      new ProviderInternalError({
        providerId,
        operation: "bringUp.volumeRootInit",
        message,
        remediation: storeErrorRemediation(
          cause,
          "Inspect durable volume initialization state before retrying.",
        ),
        cause,
      }),
  );

const isNonOwnerCompanion = (service: ServicePlan): boolean =>
  Schema.is(BuildPrepareJob)(service.extensions[BUILD_PREPARE_JOB_EXTENSION_KEY]) ||
  Schema.is(DependencyEnvironmentJob)(service.extensions[DEPENDENCY_ENVIRONMENT_EXTENSION_KEY]) ||
  service.provenance?.[CLONED_SERVICE_PROVENANCE_KEY] !== undefined;

const isRootUser = (user: string | undefined): boolean => {
  if (user === undefined || user === "") return true;
  const separator = user.indexOf(":");
  const principal = separator === -1 ? user : user.slice(0, separator);
  return principal === "root" || principal === "0";
};

const formatOctalMode = (mode: number): string => mode.toString(8).padStart(4, "0");

const serviceUsernsMode = (service: ServicePlan): string | undefined =>
  service.projectUser === undefined || serviceProjectUserMapping(service) === "image-renumber"
    ? undefined
    : `keep-id:uid=${service.projectUser.uid},gid=${service.projectUser.gid}`;

const initializationRank = (init: VolumeRootInitialization): number => {
  if (init.owner === "each-writer") return 0;
  return init.user !== undefined ? 1 : 2;
};

interface SelectedMountClaim {
  readonly service: ServicePlan;
  readonly mount: VolumeMountPlan & { readonly initialization: VolumeRootInitialization };
}

/**
 * Pick the authoritative mounting service and initialization intent for a store.
 * Ordinary services take precedence over generated jobs; `each-writer` wins
 * over single-user claims; ties break deterministically by service name.
 */
const selectMountClaim = (
  services: ReadonlyArray<ServicePlan>,
  storeName: string,
): SelectedMountClaim | undefined => {
  const candidates: Array<{
    readonly service: ServicePlan;
    readonly mount: VolumeMountPlan & { readonly initialization: VolumeRootInitialization };
    readonly job: boolean;
  }> = [];
  for (const service of services) {
    const job = isNonOwnerCompanion(service);
    for (const mount of service.mounts) {
      if (
        mount.type !== "volume" ||
        mount.store !== storeName ||
        mount.readOnly ||
        mount.subpath !== undefined ||
        mount.initialization === undefined
      )
        continue;
      candidates.push({
        service,
        mount: { ...mount, initialization: mount.initialization },
        job,
      });
    }
  }
  if (candidates.length === 0) return undefined;
  const nonJobs = candidates.filter((candidate) => !candidate.job);
  const pool = nonJobs.length > 0 ? nonJobs : candidates;
  pool.sort((left, right) => {
    const rank =
      initializationRank(left.mount.initialization) - initializationRank(right.mount.initialization);
    if (rank !== 0) return rank;
    return left.service.name < right.service.name ? -1 : left.service.name > right.service.name ? 1 : 0;
  });
  const winner = pool[0];
  return winner === undefined ? undefined : { service: winner.service, mount: winner.mount };
};

interface SettleCandidate {
  readonly service: ServicePlan;
  readonly target: string;
  readonly imageRef: string;
  readonly user: string;
  readonly declaredVolume: boolean;
}

interface PendingSettle {
  readonly store: AppPlanBase["stores"][number];
  readonly identity: VolumeIdentity;
  readonly candidates: ReadonlyArray<SettleCandidate>;
  /** A sharer outside this apply may still need another owner, so only a decisive root settles. */
  readonly partial: boolean;
}

const ContainerList = Schema.fromJsonString(Schema.Array(Schema.Unknown));

const mountsStore = (service: ServicePlan, storeName: string): boolean =>
  service.mounts.some((mount) => mount.type === "volume" && mount.store === storeName);

/** Count of services reachable through `dependsOn`, so a dependency always ranks before its dependents. */
const dependencyCount = (services: ReadonlyArray<ServicePlan>, service: ServicePlan): number => {
  const byName = new Map(services.map((entry) => [entry.name, entry]));
  const seen = new Set<ServicePlan["name"]>();
  const visit = (current: ServicePlan): void => {
    for (const edge of current.dependsOn) {
      if (seen.has(edge.service)) continue;
      seen.add(edge.service);
      const next = byName.get(edge.service);
      if (next !== undefined) visit(next);
    }
  };
  visit(service);
  return seen.size;
};

/**
 * Order the services that can decide a shared root's owner by how likely their
 * image is to own it: a declared VOLUME, then a non-root user, then the rest.
 */
const rankSettleCandidates = (
  services: ReadonlyArray<ServicePlan>,
  candidates: ReadonlyArray<SettleCandidate>,
): ReadonlyArray<SettleCandidate> => {
  const evidence = (candidate: SettleCandidate): number =>
    candidate.declaredVolume ? 0 : isRootUser(candidate.user) ? 2 : 1;
  return candidates
    .map((candidate) => ({
      candidate,
      keys: [
        isNonOwnerCompanion(candidate.service) ? 1 : 0,
        evidence(candidate),
        dependencyCount(services, candidate.service),
      ],
    }))
    .sort((left, right) => {
      for (const [index, key] of left.keys.entries()) {
        const difference = key - (right.keys[index] ?? 0);
        if (difference !== 0) return difference;
      }
      return left.candidate.service.name < right.candidate.service.name ? -1 : 1;
    })
    .map(({ candidate }) => candidate);
};

/** Strip Docker/Podman multiplexed 8-byte log frames when present; otherwise return raw text. */
const decodeLogBody = (raw: string): string => {
  const bytes = new TextEncoder().encode(raw);
  if (bytes.length < 8) return raw;
  let offset = 0;
  const chunks: Uint8Array[] = [];
  while (offset + 8 <= bytes.length) {
    const stream = bytes[offset];
    if (
      (stream !== 1 && stream !== 2) ||
      bytes[offset + 1] !== 0 ||
      bytes[offset + 2] !== 0 ||
      bytes[offset + 3] !== 0
    ) {
      return raw;
    }
    const view = new DataView(bytes.buffer, bytes.byteOffset + offset + 4, 4);
    const length = view.getUint32(0, false);
    if (offset + 8 + length > bytes.length) return raw;
    chunks.push(bytes.subarray(offset + 8, offset + 8 + length));
    offset += 8 + length;
  }
  if (offset !== bytes.length) return raw;
  const decoder = new TextDecoder();
  return chunks.map((chunk) => decoder.decode(chunk)).join("");
};

const apiRequest = (options: VolumeRootInitOptions, req: EngineHttpRequest) => {
  const send = options.api.request;
  if (send === undefined) {
    return Effect.fail(
      new ProviderUnavailableError({
        providerId: options.ctx.providerId,
        operation: "bringUp.volumeRootInit",
        message: `provider-${options.ctx.providerId} API client is unavailable for volume root initialization.`,
        remediation: options.ctx.remediation,
      }),
    );
  }
  return send(req);
};

const readHelperStderrText = (options: VolumeRootInitOptions, containerName: string) => {
  const req: EngineHttpRequest = {
    method: "GET",
    path: `/containers/${encodeURIComponent(containerName)}/logs?stdout=false&stderr=true&tail=50`,
  };
  if (options.api.stream !== undefined) {
    return decodeLogStream(options.api.stream(req)).pipe(
      Stream.runCollect,
      Effect.map((lines) => lines.map((entry) => entry.line).join("\n")),
      Effect.catch(() => Effect.succeed("")),
    );
  }
  return apiRequest(options, req).pipe(
    Effect.map((response) => (response.status === 200 ? decodeLogBody(response.body) : "")),
    Effect.catch(() => Effect.succeed("")),
  );
};

/**
 * Partition work into batches sharing one image and `UsernsMode`, ensuring no
 * batch contains two targets where one is an ancestor of the other so copy-up
 * and filesystem-boundary checks stay isolated per volume.
 */
const buildBatches = (items: ReadonlyArray<PendingVolumeWork>): ReadonlyArray<HelperBatch> => {
  const sorted = [...items].sort((left, right) => {
    const depth = left.target.split("/").length - right.target.split("/").length;
    if (depth !== 0) return depth;
    return left.target < right.target ? -1 : left.target > right.target ? 1 : 0;
  });
  const batches: HelperBatch[] = [];
  for (const item of sorted) {
    const imageRef = item.service.artifact?.kind === "ref" ? item.service.artifact.ref : undefined;
    if (imageRef === undefined) continue;
    const match = batches.find(
      (batch) =>
        batch.imageRef === imageRef &&
        batch.usernsMode === item.usernsMode &&
        !batch.items.some(
          (existing) =>
            mountTargetCovers(existing.target, item.target) ||
            mountTargetCovers(item.target, existing.target),
        ),
    );
    if (match !== undefined) {
      match.items.push(item);
    } else {
      batches.push({
        imageRef,
        service: item.service,
        usernsMode: item.usernsMode,
        items: [item],
      });
    }
  }
  return batches;
};

/** Whether a settle-only helper may have left its marker on the volume. */
interface SettleProgress {
  markerMayRemain: boolean;
}

const runHelperBatch = Effect.fnUntraced(function* (
  options: VolumeRootInitOptions,
  batch: HelperBatch,
  delivery: ReturnType<typeof containerHelperDelivery>,
  settle?: SettleProgress,
) {
  if (options.signal?.aborted === true) return yield* Effect.interrupt;
  const helperUser = batch.user ?? "0:0";
  const runNonce = randomUUID().replaceAll("-", "").slice(0, 12);
  const name = `lando-volinit-${runNonce}`;
  const owner = yield* helperOwnerIdentityFor(undefined);
  const labels = ephemeralDataHelperLabels({
    providerId: options.ctx.providerId,
    remove: true,
    app: String(options.plan.id),
    ...(options.plan.identity === undefined ? {} : { appRoot: options.plan.identity.appRoot }),
    ...(batch.items.length === 1 && batch.items[0] !== undefined ? { store: batch.items[0].store.name } : {}),
    ...(owner === undefined ? {} : { owner }),
  });

  const binds: string[] = [];
  const mounts: Array<Record<string, unknown>> = [
    {
      Type: "bind",
      Source: delivery.source,
      Target: CONTAINER_HELPER_TARGET,
      ReadOnly: true,
    },
  ];
  for (const item of batch.items) {
    if (requiresLongMountSyntax(item.target)) {
      mounts.push({
        Type: "volume",
        Source: item.identity.nativeName,
        Target: item.target,
        ReadOnly: false,
        ...("settleOnly" in item.helperTarget ? { VolumeOptions: { NoCopy: true } } : {}),
      });
    } else {
      // A settle leaves copy-up to the services: whichever image ships content still provides it.
      const nocopy = "settleOnly" in item.helperTarget ? ":nocopy" : "";
      binds.push(`${item.identity.nativeName}:${item.target}${nocopy}`);
    }
  }

  const payload = JSON.stringify({
    targets: batch.items.map((item) => {
      const settleMarker = settleMarkerFor(options.dialect, item.identity, runNonce);
      return settleMarker === undefined ? item.helperTarget : { ...item.helperTarget, settleMarker };
    }),
  });
  const volumeNames = batch.items.map((item) => item.store.name);

  const failBatch = (message: string, details?: unknown, cause?: unknown) =>
    redactProviderError(
      new ProviderInternalError({
        providerId: options.ctx.providerId,
        operation: "bringUp.volumeRootInit",
        message,
        remediation: "Inspect the volume and service image user configuration, then retry `lando start`.",
        ...(details === undefined ? {} : { details: redactDetails(details, options.redactor) }),
        ...(cause === undefined ? {} : { cause }),
      }),
      options.redactor,
    );

  return yield* Effect.scoped(
    Effect.acquireUseRelease(
      Effect.gen(function* () {
        registerActiveHelper(name);
        const createResponse = yield* apiRequest(options, {
          method: "POST",
          path: `/containers/create?name=${encodeURIComponent(name)}`,
          body: {
            Image: batch.imageRef,
            User: helperUser,
            Entrypoint: [delivery.executable, INIT_VOLUME_ROOTS_SUBCOMMAND],
            Cmd: [payload],
            Labels: labels,
            AttachStdout: false,
            AttachStderr: true,
            HostConfig: withContainerSysctls(options.dialect.engine, {
              NetworkMode: "none",
              // A non-root helper must still write its marker into a root it does not own.
              ...(isRootUser(helperUser) ? {} : { CapAdd: ["DAC_OVERRIDE", "FOWNER"] }),
              LogConfig: options.dialect.defaultLogConfig,
              ...(batch.usernsMode === undefined ? {} : { UsernsMode: batch.usernsMode }),
              ...(binds.length === 0 ? {} : { Binds: binds }),
              Mounts: mounts,
            }),
          },
          ...(options.signal === undefined ? {} : { signal: options.signal }),
        }).pipe(Effect.onError(() => Effect.sync(() => releaseActiveHelper(name))));
        if (createResponse.status !== 201 && createResponse.status !== 200) {
          releaseActiveHelper(name);
          return yield* Effect.fail(
            failBatch(
              withApiReason(
                `Failed to create fresh-volume root initializer for ${volumeNames.join(", ")} (HTTP ${createResponse.status}).`,
                { status: createResponse.status, body: createResponse.body },
                options.redactor,
              ),
              { volumes: volumeNames, status: createResponse.status, body: createResponse.body },
            ),
          );
        }
        return name;
      }),
      (containerName) => {
        const startHelper = (signal?: AbortSignal) =>
          apiRequest(options, {
            method: "POST",
            path: `/containers/${encodeURIComponent(containerName)}/start`,
            ...(signal === undefined ? {} : { signal }),
          });
        const waitForHelper = (signal?: AbortSignal) =>
          waitNativeContainer(containerName, {
            api: options.api,
            ctx: options.ctx,
            dialect: options.dialect.wait,
            ...(signal === undefined ? {} : { signal }),
          });
        // A run that finds the marker removes it and exits 0; one that finds none may write it again.
        // It runs without the start's abort signal, which may be what got us here.
        const removeMarker = Effect.gen(function* () {
          for (let attempt = 0; attempt < 2; attempt += 1) {
            yield* startHelper();
            const waited = yield* waitForHelper();
            if (waited._tag === "Missing" || waited.exitCode === 0) return;
          }
        }).pipe(Effect.interruptible, Effect.timeoutOption("5 seconds"), Effect.ignore);
        return Effect.gen(function* () {
          const startedAt = Date.now();
          const maxPasses = options.dialect.engine === "libpod" ? 2 : 1;
          for (let pass = 0; pass < maxPasses; pass += 1) {
            if (settle !== undefined) settle.markerMayRemain = true;
            const startResponse = yield* startHelper(options.signal);
            if (startResponse.status < 200 || startResponse.status >= 300) {
              if (settle !== undefined && pass === 0) settle.markerMayRemain = false;
              return yield* Effect.fail(
                failBatch(
                  withApiReason(
                    `Failed to start fresh-volume root initializer for ${volumeNames.join(", ")} (HTTP ${startResponse.status}).`,
                    { status: startResponse.status, body: startResponse.body },
                    options.redactor,
                  ),
                  { volumes: volumeNames, status: startResponse.status, body: startResponse.body },
                ),
              );
            }
            const waited = yield* waitForHelper(options.signal);
            if (waited._tag === "Missing") {
              return yield* Effect.fail(
                failBatch(
                  `Fresh-volume root initializer for ${volumeNames.join(", ")} disappeared before exiting.`,
                  { volumes: volumeNames },
                ),
              );
            }
            if (waited.exitCode === 0) {
              yield* Effect.logDebug("Initialized fresh volume roots.").pipe(
                Effect.annotateLogs({
                  providerId: options.ctx.providerId,
                  volumes: volumeNames.join(","),
                  passes: pass + 1,
                  usernsMode: batch.usernsMode ?? "default",
                  durationMs: Date.now() - startedAt,
                }),
              );
              return true;
            }
            if (waited.exitCode === INIT_VOLUME_ROOTS_INDECISIVE_EXIT_CODE && pass === 0) return false;
            if (
              waited.exitCode === INIT_VOLUME_ROOTS_SETTLE_EXIT_CODE &&
              options.dialect.engine === "libpod" &&
              pass === 0
            ) {
              continue;
            }
            // The helper reports its own failures only with the marker gone; a signal may leave it.
            if (settle !== undefined && pass === 0 && waited.exitCode <= 128) settle.markerMayRemain = false;
            const stderrText = yield* readHelperStderrText(options, containerName);
            const stderrTail = boundedDiagnostic(stderrText, (value) => options.redactor.redactValue(value));
            return yield* Effect.fail(
              failBatch(
                `Fresh-volume root initialization for ${volumeNames.join(", ")} failed with exit code ${waited.exitCode}${stderrTail !== undefined && stderrTail.length > 0 ? `: ${stderrTail}` : "."}`,
                { volumes: volumeNames, exitCode: waited.exitCode, stderrTail },
              ),
            );
          }
          return true;
        }).pipe(Effect.onError(() => (settle?.markerMayRemain === true ? removeMarker : Effect.void)));
      },
      (containerName) =>
        Effect.sync(() => releaseActiveHelper(containerName)).pipe(
          Effect.andThen(
            removeRuntimeContainer(
              {
                request: (req) =>
                  apiRequest(options, req).pipe(Effect.map((response) => ({ ...response, body: "" }))),
              },
              containerName,
              {
                providerId: options.ctx.providerId,
                operation: "bringUp.volumeRootInit.remove",
                remediation: options.ctx.remediation,
                env: {},
                redactor: options.redactor,
              },
            ),
          ),
          Effect.ignore,
        ),
    ),
  );
});

const resolveHelperDelivery = Effect.fnUntraced(function* (options: VolumeRootInitOptions) {
  if (options.resolveContainerHelper === undefined || options.helperTarget === undefined) {
    return yield* Effect.fail(
      new ProviderInternalError({
        providerId: options.ctx.providerId,
        operation: "bringUp.volumeRootInit",
        message: "The container helper is unavailable for fresh-volume root initialization.",
        remediation: "Check the provider architecture and reinstall Lando's container helper.",
      }),
    );
  }
  const helper = yield* options.resolveContainerHelper(options.helperTarget).pipe(
    mapFailures(
      (cause) =>
        new ProviderInternalError({
          providerId: options.ctx.providerId,
          operation: "bringUp.volumeRootInit",
          message: cause.message,
          remediation: cause.remediation,
          cause,
        }),
    ),
  );
  return containerHelperDelivery(helper);
});

/**
 * Initialize the roots of proven fresh, Lando-created volumes before any
 * consumer container or job starts.
 *
 * Fast-path: reads only local `volume-initialization` receipts. Existing,
 * adopted, pre-v2, and already-initialized volumes trigger zero container
 * daemon requests.
 */
export const initializeFreshVolumeRoots = Effect.fn("RuntimeProvider.initializeFreshVolumeRoots")(function* (
  options: VolumeRootInitOptions,
): Effect.fn.Return<void, ProviderError> {
  if (options.stores.length === 0) return;
  const storeOption = yield* Effect.serviceOption(StateStore);
  if (Option.isNone(storeOption)) return;
  const stateStore = storeOption.value;

  const endpointNamespace = options.endpointNamespace;
  if (endpointNamespace === undefined && options.locateVolume === undefined) return;

  const services = options.services ?? Object.values(options.plan.services);
  if (services.length === 0) return;

  const locate =
    options.locateVolume ??
    ((ref: Parameters<RuntimeProviderShape["locateVolume"]>[0]) =>
      locateVolumeOnApi(
        {
          providerId: options.ctx.providerId,
          api: options.api,
          ...(endpointNamespace === undefined ? {} : { endpointNamespace }),
        },
        ref,
        { metadataOnly: true },
      ));

  const dataId = planDataId(options.plan);
  const pendingItems: PendingVolumeWork[] = [];
  const ensured = options.ensuredImages ?? new Map<string, string | undefined>();
  const pendingSettles: PendingSettle[] = [];
  const imageConfigs = new Map<string, ImageConfig | undefined>();

  const ensureServiceImage = Effect.fnUntraced(function* (service: ServicePlan) {
    if (service.artifact?.kind !== "ref") return;
    if (ensured.has(service.name)) return;
    ensured.set(
      service.name,
      yield* options.ensureImage?.({ service, ref: service.artifact.ref, force: false }) ??
        Effect.succeed(undefined),
    );
  });

  const serviceImageConfig = Effect.fnUntraced(function* (service: ServicePlan) {
    if (imageConfigs.has(service.name)) return imageConfigs.get(service.name);
    if (service.artifact?.kind !== "ref" || options.api.request === undefined) {
      imageConfigs.set(service.name, undefined);
      return undefined;
    }
    yield* ensureServiceImage(service);
    const image = yield* inspectImageConfig({
      baseRef: service.artifact.ref,
      providerId: options.ctx.providerId,
      request: options.api.request,
      operation: "bringUp.create",
      subject: "service image",
    });
    imageConfigs.set(service.name, image);
    return image;
  });

  const resolveEffectiveServiceUser = Effect.fnUntraced(function* (service: ServicePlan) {
    const planned = createUser(service);
    if (planned.source === "plan") return planned.user;
    const raw = (yield* serviceImageConfig(service))?.user;
    return raw === undefined || raw === ""
      ? undefined
      : yield* validateDockerfileUser(
          raw,
          "service image user",
          options.ctx.providerId,
          "bringUp.volumeRootInit",
        );
  });

  const settleCandidates = Effect.fnUntraced(function* (storeName: string) {
    const candidates: SettleCandidate[] = [];
    for (const service of services) {
      if (service.artifact?.kind !== "ref") continue;
      for (const mount of service.mounts) {
        if (mount.type !== "volume" || mount.store !== storeName) continue;
        if (mount.readOnly || mount.subpath !== undefined) continue;
        const image = yield* Effect.option(serviceImageConfig(service));
        const user = yield* Effect.option(resolveEffectiveServiceUser(service));
        if (Option.isNone(image) || Option.isNone(user)) continue;
        candidates.push({
          service,
          target: mount.target,
          imageRef: service.artifact.ref,
          user: user.value ?? "0:0",
          declaredVolume: image.value?.volumes.includes(mount.target) === true,
        });
      }
    }
    return rankSettleCandidates(services, candidates);
  });

  const writeRoot = (
    store: AppPlanBase["stores"][number],
    identity: VolumeIdentity,
    operation: "skipRoot" | "deferRoot",
  ) =>
    Effect.uninterruptible(
      volumeInitialization(stateStore, identity).pipe(
        Effect.flatMap((handle) => handle[operation]),
        wrapStoreFailure(options.ctx.providerId, `Could not settle volume root state for ${store.name}.`),
      ),
    );

  const starting = new Map(services.map((service) => [service.name, service]));
  const sharersOf = (storeName: string): ReadonlyArray<ServicePlan> =>
    [
      ...services,
      ...Object.values((options.fullPlan ?? options.plan).services).filter(
        (service) => !starting.has(service.name),
      ),
    ].filter((service) => mountsStore(service, storeName));
  const isPartial = (sharers: ReadonlyArray<ServicePlan>): boolean =>
    sharers.some((service) => !starting.has(service.name));

  /** Whether some sharer names an owner for the root; unknown image users count, without fetching the image. */
  const hasOwnerClaim = Effect.fnUntraced(function* (sharers: ReadonlyArray<ServicePlan>, storeName: string) {
    for (const service of sharers) {
      for (const mount of service.mounts) {
        if (mount.type !== "volume" || mount.store !== storeName) continue;
        if (mount.readOnly || mount.subpath !== undefined || mount.initialization === undefined) continue;
        if (mount.initialization.owner === "each-writer" || mount.initialization.user !== undefined)
          return true;
        if (createUser(service).source === "image" && !starting.has(service.name)) return true;
        if (!isRootUser(yield* resolveEffectiveServiceUser(service))) return true;
      }
    }
    return false;
  });

  /** Whether a container may be using the volume; an unreadable list counts as one that does. */
  const mayBeInUse = (identity: VolumeIdentity) =>
    apiRequest(options, {
      method: "GET",
      path: `/containers/json?filters=${encodeEngineFilters({ volume: [identity.nativeName], status: ["running", "paused", "stopping", "unknown"] })}`,
    }).pipe(
      Effect.map((response) => {
        const containers = Schema.decodeUnknownOption(ContainerList)(response.body);
        return response.status !== 200 || Option.isNone(containers) || containers.value.length > 0;
      }),
      Effect.catch(() => Effect.succeed(true)),
    );

  const seenStores = new Set<string>();
  for (const store of options.stores) {
    if (seenStores.has(store.name)) continue;
    seenStores.add(store.name);

    // Fast-path: check local receipt before touching the container daemon.
    if (endpointNamespace !== undefined) {
      const key = JSON.stringify([`endpoint:${endpointNamespace}`, store.name]);
      const localRecord = yield* readVolumeInitialization(stateStore, key).pipe(
        wrapStoreFailure(
          options.ctx.providerId,
          `Could not read volume initialization receipt for ${store.name}.`,
        ),
      );
      if (localRecord === null || localRecord.identity.origin !== "created") continue;
      const deferred = localRecord.sharedRoot === "undecided";
      if (
        deferred ? isPartial(sharersOf(store.name)) : (localRecord.root ?? "initialized") === "initialized"
      ) {
        continue;
      }
    }

    const ref = { app: dataId, store: store.name, scope: store.scope };
    const observed = yield* locate(ref, { metadataOnly: true });
    const identity = observed.identity;
    if (observed.presence !== "present" || identity === undefined || identity.origin !== "created") {
      continue;
    }
    const record = yield* readVolumeInitialization(stateStore, identity.coordinationKey).pipe(
      wrapStoreFailure(
        options.ctx.providerId,
        `Could not read volume initialization receipt for ${store.name}.`,
      ),
    );
    const deferred = volumeRootSettleDeferred(record, identity);
    if (!deferred && !volumeNeedsRootInitialization(record, identity)) continue;

    const settleSkipped = writeRoot(store, identity, "skipRoot").pipe(Effect.asVoid);

    const settleUnclaimed = Effect.gen(function* () {
      const sharers = sharersOf(store.name);
      const partial = isPartial(sharers);
      if (
        options.dialect.engine !== "libpod" ||
        sharers.length < 2 ||
        // Other apps share a global cache unseen, so its owner cannot wait for them.
        (partial && store.scope === "global" && store.kind === "cache") ||
        (yield* hasOwnerClaim(sharers, store.name))
      )
        return yield* settleSkipped;
      if (deferred) {
        if (partial) return;
        // Mounting an empty volume makes Podman reset its owner, even under a running service.
        if (yield* mayBeInUse(identity)) return yield* settleSkipped;
      }
      const startsTogether = sharers.filter((service) => starting.has(service.name)).length > 1;
      const candidates = startsTogether ? yield* settleCandidates(store.name) : [];
      pendingSettles.push({ store, identity, candidates, partial });
    });

    if (deferred) {
      yield* settleUnclaimed;
      continue;
    }

    const claim = selectMountClaim(services, store.name);
    if (claim === undefined) {
      yield* settleUnclaimed;
      continue;
    }

    const { service, mount } = claim;
    const init = mount.initialization;
    if (service.artifact?.kind !== "ref") {
      yield* settleSkipped;
      continue;
    }

    if (init.owner === "each-writer") {
      yield* ensureServiceImage(service);
      pendingItems.push({
        store,
        identity,
        service,
        target: mount.target,
        helperTarget: {
          path: mount.target,
          user: EACH_WRITER_USER,
          mode: EACH_WRITER_MODE,
          recursive: false,
        },
        // Shared caches must initialize in the default userns so 0:0 maps to
        // container root and sticky 1777 is writable across every userns mode.
        usernsMode: undefined,
      });
    } else {
      const targetUser = init.user !== undefined ? init.user : yield* resolveEffectiveServiceUser(service);
      if (targetUser === undefined || (init.user === undefined && isRootUser(targetUser))) {
        yield* settleUnclaimed;
        continue;
      }
      yield* ensureServiceImage(service);
      pendingItems.push({
        store,
        identity,
        service,
        target: mount.target,
        helperTarget: {
          path: mount.target,
          user: targetUser,
          mode: formatOctalMode(init.mode),
          recursive: true,
          ...(init.mountParents === undefined || init.mountParents.length === 0
            ? {}
            : { mountParents: init.mountParents }),
        },
        usernsMode: serviceUsernsMode(service),
      });
    }
  }

  // Recorded before any helper runs, so that no claim may re-own these volumes later.
  const deferredSettles: PendingSettle[] = [];
  for (const pending of pendingSettles) {
    const deferred = yield* writeRoot(pending.store, pending.identity, "deferRoot");
    if (deferred) deferredSettles.push(pending);
  }

  const resolveDelivery = yield* Effect.cached(resolveHelperDelivery(options));

  for (const batch of buildBatches(pendingItems)) {
    const delivery = yield* resolveDelivery;
    const claimed: PendingVolumeWork[] = [];
    for (const item of batch.items) {
      const handle = yield* volumeInitialization(stateStore, item.identity).pipe(
        wrapStoreFailure(
          options.ctx.providerId,
          `Could not open volume initialization state for ${item.store.name}.`,
        ),
      );
      const began = yield* Effect.uninterruptible(handle.beginRoot).pipe(
        wrapStoreFailure(
          options.ctx.providerId,
          `Could not claim volume root initialization for ${item.store.name}.`,
        ),
      );
      if (began) claimed.push(item);
    }
    if (claimed.length === 0) continue;
    const claimedBatch: HelperBatch = { ...batch, items: claimed };
    yield* runHelperBatch(options, claimedBatch, delivery).pipe(
      Effect.tapError(() =>
        Effect.uninterruptible(
          Effect.forEach(
            claimed,
            (item) =>
              volumeInitialization(stateStore, item.identity).pipe(
                Effect.flatMap((handle) => handle.failRoot),
                Effect.ignore,
              ),
            { discard: true },
          ),
        ),
      ),
    );
    yield* Effect.uninterruptible(
      Effect.forEach(
        claimed,
        (item) =>
          volumeInitialization(stateStore, item.identity).pipe(
            Effect.flatMap((handle) => handle.finishRoot),
            wrapStoreFailure(
              options.ctx.providerId,
              `Could not persist volume root initialization completion for ${item.store.name}.`,
            ),
            Effect.flatMap((finished) =>
              finished
                ? Effect.void
                : Effect.fail(
                    new ProviderInternalError({
                      providerId: options.ctx.providerId,
                      operation: "bringUp.volumeRootInit",
                      message: `Could not settle volume root initialization for ${item.store.name}.`,
                      remediation: "Inspect durable volume initialization state before retrying.",
                    }),
                  ),
            ),
          ),
        { discard: true },
      ),
    );
  }

  for (const { identity, store, candidates, partial } of deferredSettles) {
    const trySettle = ({ service, target, imageRef, user }: SettleCandidate, decisiveOnly: boolean) => {
      const usernsMode = serviceUsernsMode(service);
      const helperTarget = { path: target, settleOnly: true as const, decisiveOnly };
      const items = [{ store, identity, service, target, helperTarget, usernsMode }];
      const progress: SettleProgress = { markerMayRemain: false };
      return resolveDelivery.pipe(
        Effect.flatMap((delivery) =>
          runHelperBatch(options, { imageRef, user, service, usernsMode, items }, delivery, progress),
        ),
        Effect.map((settled) => (settled ? ("settled" as const) : ("indecisive" as const))),
        // Settling is an extra: a candidate that fails without touching the volume just cannot decide.
        Effect.catch((error) =>
          progress.markerMayRemain
            ? Effect.fail(error)
            : Effect.logDebug("A service could not settle its shared volume root.").pipe(
                Effect.annotateLogs({ volume: store.name, service: service.name, reason: error.message }),
                Effect.as("failed" as const),
              ),
        ),
      );
    };
    let settled = false;
    let indecisive: SettleCandidate | undefined;
    for (const [index, candidate] of candidates.entries()) {
      const outcome = yield* trySettle(candidate, partial || index < candidates.length - 1);
      settled = outcome === "settled";
      if (settled) break;
      if (outcome === "indecisive") indecisive ??= candidate;
    }
    if (!settled && !partial && indecisive !== undefined) yield* trySettle(indecisive, false);
    if (settled || !partial) yield* writeRoot(store, identity, "skipRoot");
  }
});
