import { randomBytes } from "node:crypto";
import {
  decodeImageInspectDigest,
  libpodLifecycleDialect,
  parseImageReference,
} from "@lando/container-runtime/dialect";
import {
  type EngineHttpRequest,
  type PodmanApiClient,
  type ProviderErrorContext,
  buildContainerRemoveRequest,
} from "@lando/container-runtime/engine-api";
import { APP_LABEL, PROVIDER_LABEL } from "@lando/container-runtime/labels";
import { listLabeledContainerRows } from "@lando/container-runtime/podman/discover";
import {
  buildVolumePruneRequest,
  parseVolumePruneResult,
} from "@lando/container-runtime/podman/volume-prune";
import { mapFailures } from "@lando/sdk/command-result";
import { sha256Hex } from "@lando/sdk/digest";
import { ProviderUnavailableError } from "@lando/sdk/errors";
import type { PluginStateStore } from "@lando/sdk/plugins";
import { runProbe } from "@lando/sdk/probe";
import { type AppRef, fileSyncVolumeName } from "@lando/sdk/schema";
import { storeErrorRemediation } from "@lando/state-store";
import { Duration, Effect, Predicate, Schema } from "effect";
import {
  type Receipt,
  WindowsSyncHelperReceipt,
  changeReceipt,
  openReceipt,
  stateFailure,
} from "./windows-sync-helper-receipt.ts";

const TARGET_PATH = "/sync";
const ENTRYPOINT = ["sh", "-c"] as const;
const KEEP_ALIVE = ["while :; do sleep 3600; done"] as const;
const HELPER_USER = "0:0";
const nonce = (): string => randomBytes(32).toString("hex");
type MountIdentity = Pick<WindowsSyncHelperSpec, "appId" | "service" | "mountKey">;
const receiptKey = (spec: MountIdentity): string =>
  `${sha256Hex(JSON.stringify([spec.appId, spec.service, spec.mountKey]))}.json`;
const withReceiptLock = <A, E>(
  stateStore: PluginStateStore,
  spec: MountIdentity,
  body: Effect.Effect<A, E>,
) =>
  stateStore
    .withLock(`windows-sync-helper-${receiptKey(spec)}`, body)
    .pipe(mapFailures((cause) => (cause instanceof ProviderUnavailableError ? cause : stateFailure(cause))));

const REMEDIATION =
  "Inspect the named volume and sync helper in the managed Podman machine, then retry with resources owned by this app.";

export interface WindowsSyncHelperSpec {
  readonly appId: string;
  readonly appName: string;
  readonly root?: string;
  readonly service: string;
  readonly mountKey: string;
  /** Immutable image reference; the caller selects a helper image with a shell and sleep. */
  readonly image: string;
  readonly owner?: string;
  readonly group?: string;
}

export interface WindowsSyncHelperEndpoint {
  readonly containerId: string;
  readonly containerName: string;
  readonly volumeName: string;
  readonly path: typeof TARGET_PATH;
}

type Api = Pick<PodmanApiClient, "request">;
type DisposalApi = Api & { readonly verifyStorage: Effect.Effect<void, ProviderUnavailableError> };
type JsonRecord = Record<string, unknown>;

const record = (value: unknown): JsonRecord | undefined => (Predicate.isObject(value) ? value : undefined);

const strings = (value: unknown): ReadonlyArray<string> | undefined =>
  Array.isArray(value) && value.every((item) => typeof item === "string") ? value : undefined;

const parse = (body: string): JsonRecord | undefined => {
  try {
    return record(JSON.parse(body));
  } catch {
    return undefined;
  }
};

const failure = (operation: string, message: string, cause?: unknown): ProviderUnavailableError =>
  new ProviderUnavailableError({
    providerId: "lando",
    operation,
    message,
    remediation: storeErrorRemediation(cause, REMEDIATION),
    cause,
  });

const request = (api: Api, input: EngineHttpRequest) =>
  api.request === undefined
    ? Effect.fail(failure("syncHelper", "The managed Podman API client cannot make requests."))
    : api.request(input);

const sameStrings = (actual: unknown, expected: ReadonlyArray<string>): boolean => {
  const entries = strings(actual);
  return (
    entries !== undefined &&
    entries.length === expected.length &&
    entries.every((entry, index) => entry === expected[index])
  );
};

const sameLabels = (actual: unknown, expected: Readonly<Record<string, string>>): boolean => {
  const labels = record(actual);
  return (
    labels !== undefined &&
    Object.keys(labels).filter((key) => key.startsWith("dev.lando.")).length ===
      Object.keys(expected).length &&
    Object.entries(expected).every(([key, value]) => labels[key] === value)
  );
};

const emptyCollection = (value: unknown): boolean =>
  value === undefined ||
  value === null ||
  (Array.isArray(value)
    ? value.length === 0
    : record(value) !== undefined && Object.keys(value).length === 0);

const defaultNamespace = (value: unknown): boolean =>
  value === undefined ||
  value === null ||
  value === "" ||
  value === "private" ||
  value === "shareable" ||
  value === "auto";

const safeHostConfig = (host: JsonRecord | undefined): boolean =>
  host !== undefined &&
  (host.Privileged === undefined || host.Privileged === false) &&
  (host.PublishAllPorts === undefined || host.PublishAllPorts === false) &&
  (host.AutoRemove === undefined || host.AutoRemove === false) &&
  emptyCollection(host.Devices) &&
  emptyCollection(host.DeviceRequests) &&
  emptyCollection(host.PortBindings) &&
  emptyCollection(host.CapAdd) &&
  emptyCollection(host.SecurityOpt) &&
  emptyCollection(host.Sysctls) &&
  emptyCollection(host.VolumesFrom) &&
  defaultNamespace(host.PidMode) &&
  defaultNamespace(host.IpcMode) &&
  defaultNamespace(host.UTSMode) &&
  defaultNamespace(host.UsernsMode) &&
  defaultNamespace(host.CgroupnsMode);

const validSpec = (spec: WindowsSyncHelperSpec): boolean =>
  [spec.appId, spec.appName, spec.service, spec.mountKey].every(
    (part) => part.length > 0 && !part.includes("/") && !part.includes("\0"),
  ) &&
  /@sha256:[a-f0-9]{64}$/u.test(spec.image) &&
  ((spec.owner === undefined && spec.group === undefined) ||
    (spec.owner !== undefined &&
      spec.group !== undefined &&
      /^\d+$/u.test(spec.owner) &&
      /^\d+$/u.test(spec.group)));

const identity = (spec: WindowsSyncHelperSpec) => {
  const volumeName = fileSyncVolumeName(spec.appName, spec.service, spec.mountKey);
  const digest = sha256Hex(
    JSON.stringify([
      spec.appId,
      spec.appName,
      spec.service,
      spec.mountKey,
      volumeName,
      spec.image,
      ENTRYPOINT,
      KEEP_ALIVE,
      HELPER_USER,
      TARGET_PATH,
      spec.owner ?? null,
      spec.group ?? null,
    ]),
  );
  const safeApp = spec.appId.replace(/[^a-zA-Z0-9_.-]/gu, "-").slice(0, 32);
  return {
    volumeName,
    containerName: `lando-sync-${safeApp}-${digest.slice(0, 16)}`,
    digest,
  };
};

/** Podman may report a cached tag in Config.Image even when created from a pinned ref. */
const matchesPinnedImage = Effect.fnUntraced(function* (api: Api, body: JsonRecord, image: string) {
  const inspected = yield* request(api, {
    method: "GET",
    path: `/images/${encodeURIComponent(image)}/json` as EngineHttpRequest["path"],
  }).pipe(
    mapFailures((cause) =>
      failure("syncHelper.image.inspect", "Podman image identity could not be verified.", cause),
    ),
  );
  if (inspected.status !== 200) return false;
  const resolved = parse(inspected.body);
  const resolvedId = resolved?.Id;
  const repoDigests = resolved?.RepoDigests;
  return (
    typeof resolvedId === "string" &&
    resolvedId.length > 0 &&
    typeof body.Image === "string" &&
    body.Image.length > 0 &&
    resolvedId.replace(/^sha256:/u, "") === body.Image.replace(/^sha256:/u, "") &&
    decodeImageInspectDigest({ RepoDigests: repoDigests }, image) === parseImageReference(image).tag
  );
});

const labelsFor = (
  spec: WindowsSyncHelperSpec,
  digest: string,
  kind: "volume" | "helper",
  resourceNonce: string,
): Readonly<Record<string, string>> => ({
  [PROVIDER_LABEL]: "lando",
  [APP_LABEL]: spec.appId,
  "dev.lando.sync.service": spec.service,
  "dev.lando.sync.mount-key": spec.mountKey,
  "dev.lando.sync.kind": kind,
  "dev.lando.sync.spec-sha256": digest,
  "dev.lando.sync.nonce": resourceNonce,
});

const inspectVolume = (api: Api, name: string) =>
  request(api, { method: "GET", path: `/volumes/${encodeURIComponent(name)}` }).pipe(
    Effect.flatMap((response) => {
      if (response.status === 404) return Effect.succeed(undefined);
      if (response.status !== 200) {
        return Effect.fail(
          failure("syncHelper.volume.inspect", `Podman volume inspect failed with HTTP ${response.status}.`),
        );
      }
      const body = parse(response.body);
      if (body === undefined) {
        return Effect.fail(
          failure("syncHelper.volume.inspect", "Podman returned malformed volume inspect JSON."),
        );
      }
      return Effect.succeed(body);
    }),
  );

const requireOwnedVolume = (
  body: JsonRecord,
  name: string,
  labels: Readonly<Record<string, string>>,
  createdAt: string,
) =>
  body.Name === name &&
  body.Driver === "local" &&
  body.CreatedAt === createdAt &&
  emptyCollection(body.Options) &&
  sameLabels(body.Labels, labels)
    ? Effect.void
    : Effect.fail(
        failure(
          "syncHelper.volume",
          "The sync volume exists with foreign ownership or a different specification.",
        ),
      );

const inspectContainer = (api: Api, name: string) =>
  request(api, { method: "GET", path: `/containers/${encodeURIComponent(name)}/json` }).pipe(
    Effect.flatMap((response) => {
      if (response.status === 404) return Effect.succeed(undefined);
      if (response.status !== 200) {
        return Effect.fail(
          failure(
            "syncHelper.container.inspect",
            `Podman container inspect failed with HTTP ${response.status}.`,
          ),
        );
      }
      const body = parse(response.body);
      if (body === undefined) {
        return Effect.fail(
          failure("syncHelper.container.inspect", "Podman returned malformed container inspect JSON."),
        );
      }
      return Effect.succeed(body);
    }),
  );

const ownedContainerId = Effect.fnUntraced(function* (
  api: Api,
  body: JsonRecord,
  name: string,
  spec: WindowsSyncHelperSpec,
  volumeName: string,
  labels: Readonly<Record<string, string>>,
  expectedId: string,
): Effect.fn.Return<string, ProviderUnavailableError> {
  const imageMatches = yield* matchesPinnedImage(api, body, spec.image);
  const config = record(body.Config);
  const host = record(body.HostConfig);
  const policy = record(host?.RestartPolicy);
  const mounts = Array.isArray(body.Mounts) ? body.Mounts : [];
  const mount = mounts.length === 1 ? record(mounts[0]) : undefined;
  const id = body.Id;
  const exact =
    typeof id === "string" &&
    id === expectedId &&
    (body.Name === name || body.Name === `/${name}`) &&
    imageMatches &&
    config !== undefined &&
    sameStrings(config.Entrypoint, ENTRYPOINT) &&
    sameStrings(config.Cmd, KEEP_ALIVE) &&
    config.User === HELPER_USER &&
    sameLabels(config.Labels, labels) &&
    safeHostConfig(host) &&
    host?.NetworkMode === "none" &&
    policy?.Name === "unless-stopped" &&
    mount?.Type === "volume" &&
    mount.Name === volumeName &&
    mount.Destination === TARGET_PATH &&
    mount.RW === true;
  return exact
    ? id
    : yield* Effect.fail(
        failure(
          "syncHelper.container",
          "The sync helper exists with foreign ownership or a different specification.",
        ),
      );
});

const requireCreatedAt = (body: JsonRecord): Effect.Effect<string, ProviderUnavailableError> =>
  typeof body.CreatedAt === "string" && body.CreatedAt.length > 0
    ? Effect.succeed(body.CreatedAt)
    : Effect.fail(failure("syncHelper.volume", "The sync volume has no durable instance fingerprint."));

const loadReceipt = (stateStore: PluginStateStore, spec: MountIdentity) =>
  openReceipt(stateStore, receiptKey(spec)).pipe(
    Effect.flatMap((bucket) => bucket.get),
    mapFailures(stateFailure),
  );

const collision = (kind: string) =>
  failure("syncHelper", `The ${kind} exists without a complete matching ownership receipt.`);

const requireBoundRoot = (spec: WindowsSyncHelperSpec, receipt: Receipt | null) =>
  receipt?.binding === undefined || receipt.binding.root === spec.root
    ? Effect.void
    : Effect.fail(collision("sync app root"));

/** Change only the verified volume root, never recursive app contents. */
const ensureSyncRootOwner = Effect.fn("WindowsSyncHelper.ensureSyncRootOwner")(function* (
  api: Api,
  containerId: string,
  owner: string,
  group: string,
) {
  const created = yield* request(api, {
    method: "POST",
    path: `/containers/${encodeURIComponent(containerId)}/exec`,
    body: {
      Cmd: ["chown", `${owner}:${group}`, TARGET_PATH],
      User: HELPER_USER,
      AttachStdin: false,
      AttachStdout: false,
      AttachStderr: false,
      Tty: false,
    },
  });
  const id = parse(created.body)?.Id;
  if ((created.status !== 200 && created.status !== 201) || typeof id !== "string" || id.length === 0)
    return yield* Effect.fail(
      failure("syncHelper.rootOwner", "Podman could not create the volume ownership command."),
    );
  const started = yield* request(api, {
    method: "POST",
    path: `/exec/${encodeURIComponent(id)}/start`,
    body: { Detach: true, Tty: false },
  });
  if (started.status !== 200 && started.status !== 204)
    return yield* Effect.fail(
      failure("syncHelper.rootOwner", "Podman could not start the volume ownership command."),
    );
  const result = yield* runProbe(
    {
      id: "windows-sync-root-owner",
      policy: { maxAttempts: 30, delay: Duration.millis(100), timeout: Duration.seconds(5) },
      classify: {
        success: (exitCode) => (exitCode === 0 ? "green" : "yellow"),
        failure: () => "red",
      },
    },
    request(api, { method: "GET", path: `/exec/${encodeURIComponent(id)}/json` }).pipe(
      Effect.flatMap((response) => {
        const body = parse(response.body);
        if (response.status !== 200 || body === undefined)
          return Effect.fail(
            failure("syncHelper.rootOwner", "Podman could not inspect the volume ownership command."),
          );
        if (body.Running === true) return Effect.succeed(undefined);
        if (typeof body.ExitCode !== "number")
          return Effect.fail(
            failure("syncHelper.rootOwner", "Podman returned an invalid ownership command result."),
          );
        return Effect.succeed(body.ExitCode);
      }),
    ),
  );
  if (result.outcome !== "green")
    return yield* Effect.fail(
      failure(
        "syncHelper.rootOwner",
        "The sync volume root could not be assigned to the planned development user.",
      ),
    );
});

/** Prepare a persistent Docker-transport target inside the managed Podman machine. */
export const ensureWindowsSyncHelper = (
  api: Api,
  stateStore: PluginStateStore,
  spec: WindowsSyncHelperSpec,
) =>
  withReceiptLock(
    stateStore,
    spec,
    Effect.gen(function* () {
      if (!validSpec(spec)) {
        return yield* Effect.fail(
          failure("syncHelper", "Sync helper identity is invalid or its image is not digest-pinned."),
        );
      }
      const { volumeName, containerName, digest } = identity(spec);
      let receipt = yield* loadReceipt(stateStore, spec);
      yield* requireBoundRoot(spec, receipt);
      let volume = yield* inspectVolume(api, volumeName);
      if (receipt === null) {
        if (volume !== undefined) return yield* Effect.fail(collision("sync volume"));
        const existingHelper = yield* inspectContainer(api, containerName);
        if (existingHelper !== undefined) return yield* Effect.fail(collision("sync helper"));
        receipt = yield* changeReceipt(stateStore, receiptKey(spec), {
          operation: "claim",
          specDigest: digest,
          volumeNonce: nonce(),
          helperNonce: nonce(),
          ...(spec.root === undefined
            ? {}
            : {
                binding: {
                  root: spec.root,
                  appName: spec.appName,
                  image: spec.image,
                  ...(spec.owner === undefined ? {} : { owner: spec.owner }),
                  ...(spec.group === undefined ? {} : { group: spec.group }),
                },
              }),
        });
      }
      if (receipt.specDigest !== digest) {
        return yield* Effect.fail(
          new ProviderUnavailableError({
            providerId: "lando",
            operation: "syncHelper.specification",
            message: "The helper specification changed; the existing helper and volume remain intact.",
            remediation:
              "Restore the original app name and pinned image. Changing the pinned image requires a planned migration of the existing Mutagen sessions and helper.",
          }),
        );
      }
      if (receipt.phase === "removing") return yield* Effect.fail(collision("sync helper removal"));
      if (volume === undefined) {
        if (receipt.volumeCreatedAt !== null) return yield* Effect.fail(collision("sync volume"));
        const created = yield* request(api, {
          method: "POST",
          path: "/volumes/create",
          body: {
            Name: volumeName,
            Driver: "local",
            Labels: labelsFor(spec, digest, "volume", receipt.volumeNonce),
          },
        });
        if (created.status !== 201 && created.status !== 200) {
          return yield* Effect.fail(
            failure("syncHelper.volume.create", `Podman volume create failed with HTTP ${created.status}.`),
          );
        }
        volume = yield* inspectVolume(api, volumeName);
        if (volume === undefined) return yield* Effect.fail(collision("sync volume"));
        const createdAt = yield* requireCreatedAt(volume);
        yield* requireOwnedVolume(
          volume,
          volumeName,
          labelsFor(spec, digest, "volume", receipt.volumeNonce),
          createdAt,
        );
        receipt = yield* changeReceipt(stateStore, receiptKey(spec), {
          operation: "record-volume",
          volumeCreatedAt: createdAt,
        });
      } else {
        if (receipt.volumeCreatedAt === null) return yield* Effect.fail(collision("sync volume"));
        yield* requireOwnedVolume(
          volume,
          volumeName,
          labelsFor(spec, digest, "volume", receipt.volumeNonce),
          receipt.volumeCreatedAt,
        );
      }

      let container = yield* inspectContainer(api, containerName);
      if (container === undefined) {
        if (receipt.containerId !== null) {
          return yield* Effect.fail(collision("sync helper"));
        }
        const created = yield* request(api, {
          method: "POST",
          path: `/containers/create?name=${encodeURIComponent(containerName)}`,
          body: {
            Image: spec.image,
            Entrypoint: ENTRYPOINT,
            Cmd: KEEP_ALIVE,
            User: HELPER_USER,
            Labels: labelsFor(spec, digest, "helper", receipt.helperNonce),
            HostConfig: {
              LogConfig: libpodLifecycleDialect.defaultLogConfig,
              Binds: [`${volumeName}:${TARGET_PATH}:rw`],
              NetworkMode: "none",
              RestartPolicy: { Name: "unless-stopped" },
            },
          },
        });
        if (created.status !== 201 && created.status !== 200) {
          return yield* Effect.fail(
            failure(
              "syncHelper.container.create",
              `Podman helper create failed with HTTP ${created.status}.`,
            ),
          );
        }
        const responseId = parse(created.body)?.Id;
        if (typeof responseId !== "string" || responseId.length === 0) {
          return yield* Effect.fail(collision("sync helper"));
        }
        receipt = yield* changeReceipt(stateStore, receiptKey(spec), {
          operation: "record-helper",
          containerId: responseId,
        });
        container = yield* inspectContainer(api, containerName);
        if (container === undefined) return yield* Effect.fail(collision("sync helper"));
        yield* ownedContainerId(
          api,
          container,
          containerName,
          spec,
          volumeName,
          labelsFor(spec, digest, "helper", receipt.helperNonce),
          responseId,
        );
      } else if (receipt.containerId === null) {
        return yield* Effect.fail(collision("sync helper"));
      }
      if (receipt.containerId === null) return yield* Effect.fail(collision("sync helper"));
      const containerId = yield* ownedContainerId(
        api,
        container,
        containerName,
        spec,
        volumeName,
        labelsFor(spec, digest, "helper", receipt.helperNonce),
        receipt.containerId,
      );
      if (record(container.State)?.Running !== true) {
        const started = yield* request(api, {
          method: "POST",
          path: `/containers/${encodeURIComponent(containerId)}/start`,
        });
        if (started.status !== 204 && started.status !== 304) {
          return yield* Effect.fail(
            failure("syncHelper.container.start", `Podman helper start failed with HTTP ${started.status}.`),
          );
        }
        container = yield* inspectContainer(api, containerName);
        if (container === undefined) return yield* Effect.fail(collision("sync helper"));
        yield* ownedContainerId(
          api,
          container,
          containerName,
          spec,
          volumeName,
          labelsFor(spec, digest, "helper", receipt.helperNonce),
          containerId,
        );
        if (record(container.State)?.Running !== true) {
          return yield* Effect.fail(
            failure("syncHelper.container", "The sync helper is not running after start."),
          );
        }
      }
      if (spec.owner !== undefined && spec.group !== undefined) {
        yield* ensureSyncRootOwner(api, containerId, spec.owner, spec.group);
      }
      return {
        containerId,
        containerName,
        volumeName,
        path: TARGET_PATH,
      } satisfies WindowsSyncHelperEndpoint;
    }),
  );

/** Read-only proof of an existing exact helper and volume for retained recovery. */
export const inspectWindowsSyncHelper = (
  api: Api,
  stateStore: PluginStateStore,
  spec: WindowsSyncHelperSpec,
) =>
  withReceiptLock(
    stateStore,
    spec,
    Effect.gen(function* () {
      if (!validSpec(spec))
        return yield* Effect.fail(failure("syncHelper.inspect", "Invalid sync helper identity."));
      const { volumeName, containerName, digest } = identity(spec);
      const receipt = yield* loadReceipt(stateStore, spec);
      yield* requireBoundRoot(spec, receipt);
      const volume = yield* inspectVolume(api, volumeName);
      const container = yield* inspectContainer(api, containerName);
      if (receipt === null) {
        if (volume !== undefined || container !== undefined)
          return yield* Effect.fail(collision("sync resources"));
        return undefined;
      }
      if (receipt.specDigest !== digest || receipt.phase === "removing")
        return yield* Effect.fail(collision("sync helper receipt"));
      if (receipt.volumeCreatedAt === null) {
        if (volume !== undefined || container !== undefined)
          return yield* Effect.fail(collision("sync preparation"));
        return undefined;
      }
      if (volume === undefined) return yield* Effect.fail(collision("sync volume"));
      yield* requireOwnedVolume(
        volume,
        volumeName,
        labelsFor(spec, digest, "volume", receipt.volumeNonce),
        receipt.volumeCreatedAt,
      );
      if (receipt.containerId === null) {
        if (container !== undefined) return yield* Effect.fail(collision("sync helper"));
        return { volumeName };
      }
      if (container === undefined) return yield* Effect.fail(collision("sync helper"));
      const containerId = yield* ownedContainerId(
        api,
        container,
        containerName,
        spec,
        volumeName,
        labelsFor(spec, digest, "helper", receipt.helperNonce),
        receipt.containerId,
      );
      return {
        containerId,
        containerName,
        volumeName,
        path: TARGET_PATH,
      } satisfies WindowsSyncHelperEndpoint;
    }),
  );

/** Read every native fingerprint before recording removal or issuing any destructive request. */
const inspectRemoval = Effect.fnUntraced(function* (
  api: Api,
  spec: WindowsSyncHelperSpec,
  receipt: Receipt | null,
  removeVolume: boolean,
) {
  if (!validSpec(spec)) {
    return yield* Effect.fail(
      failure("syncHelper.remove", "Sync helper identity is invalid or its image is not digest-pinned."),
    );
  }
  const { volumeName, containerName, digest } = identity(spec);
  const volume = yield* inspectVolume(api, volumeName);
  const container = yield* inspectContainer(api, containerName);
  if (receipt === null) {
    if (volume !== undefined || container !== undefined)
      return yield* Effect.fail(collision("sync resources"));
    return undefined;
  }
  if (receipt.specDigest !== digest) return yield* Effect.fail(collision("sync volume"));
  if (receipt.volumeCreatedAt === null) {
    if (!removeVolume || volume !== undefined || container !== undefined)
      return yield* Effect.fail(collision("sync preparation"));
    return { volumeName, containerName, hasVolume: false, id: undefined };
  }
  if (volume !== undefined) {
    yield* requireOwnedVolume(
      volume,
      volumeName,
      labelsFor(spec, digest, "volume", receipt.volumeNonce),
      receipt.volumeCreatedAt,
    );
  }
  if (container === undefined && receipt.phase !== "removing" && receipt.containerId !== null)
    return yield* Effect.fail(collision("sync helper"));
  if (container === undefined && !removeVolume && receipt.phase !== "removing") return undefined;
  if (volume === undefined && !(removeVolume && receipt.phase === "removing"))
    return yield* Effect.fail(collision("sync volume"));
  if (container !== undefined && receipt.containerId === null)
    return yield* Effect.fail(collision("sync helper"));
  const id =
    container === undefined || receipt.containerId === null
      ? undefined
      : yield* ownedContainerId(
          api,
          container,
          containerName,
          spec,
          volumeName,
          labelsFor(spec, digest, "helper", receipt.helperNonce),
          receipt.containerId,
        );
  return { volumeName, containerName, hasVolume: volume !== undefined, id };
});

const executeRemoval = Effect.fnUntraced(function* (
  api: DisposalApi,
  stateStore: PluginStateStore,
  spec: WindowsSyncHelperSpec,
  receipt: Receipt,
  observed: NonNullable<Effect.Success<ReturnType<typeof inspectRemoval>>>,
  removeVolume: boolean,
) {
  const { volumeName, containerName, hasVolume, id } = observed;
  if (receipt.phase === "claimed") {
    yield* api.verifyStorage;
    yield* changeReceipt(stateStore, receiptKey(spec), { operation: "forget" });
    return 0;
  }
  yield* changeReceipt(stateStore, receiptKey(spec), { operation: "begin-removal" });
  if (id !== undefined) {
    const removed = yield* request(api, buildContainerRemoveRequest(id));
    if (removed.status !== 200 && removed.status !== 204 && removed.status !== 404) {
      return yield* Effect.fail(
        failure("syncHelper.container.remove", `Podman helper remove failed with HTTP ${removed.status}.`),
      );
    }
    if ((yield* inspectContainer(api, containerName)) !== undefined)
      return yield* Effect.fail(collision("sync helper"));
  }
  if (!removeVolume) {
    yield* api.verifyStorage;
    yield* changeReceipt(stateStore, receiptKey(spec), { operation: "reset-helper", helperNonce: nonce() });
    return 0;
  }
  let removedVolumes = 0;
  if (hasVolume) {
    // Never delete by name alone. This selector is tied to the claimed volume generation.
    const pruned = yield* request(
      api,
      buildVolumePruneRequest({
        ctx: { providerId: "lando", remediation: REMEDIATION, env: { ...process.env } },
        filters: { label: [`dev.lando.sync.nonce=${receipt.volumeNonce}`] },
        all: true,
      }),
    );
    if (pruned.status !== 200) {
      return yield* Effect.fail(
        failure("syncHelper.volume.remove", "Podman could not prune the owned sync volume."),
      );
    }
    const report = parseVolumePruneResult(pruned.body);
    if (report.errors.length > 0) {
      return yield* Effect.fail(
        failure("syncHelper.volume.remove", "Podman reported an owned sync volume prune error."),
      );
    }
    if ((yield* inspectVolume(api, volumeName)) !== undefined)
      return yield* Effect.fail(collision("sync volume"));
    removedVolumes = report.pruned.some(({ id }) => id === volumeName) ? 1 : 0;
  }
  // Absence can settle a retry without a guarded native write.
  yield* api.verifyStorage;
  yield* changeReceipt(stateStore, receiptKey(spec), { operation: "forget" });
  return removedVolumes;
});

/** Remove only the recorded helper container ID. Named-volume deletion is unsafe through Podman's name-only API. */
export const removeWindowsSyncHelper = (
  api: DisposalApi,
  stateStore: PluginStateStore,
  spec: WindowsSyncHelperSpec,
  options: { readonly removeVolume?: boolean } = {},
) =>
  withReceiptLock(
    stateStore,
    spec,
    Effect.gen(function* () {
      const receipt = yield* loadReceipt(stateStore, spec);
      yield* requireBoundRoot(spec, receipt);
      const observed = yield* inspectRemoval(api, spec, receipt, options.removeVolume === true);
      if (receipt === null || observed === undefined) return false;
      yield* executeRemoval(api, stateStore, spec, receipt, observed, options.removeVolume === true);
      return true;
    }),
  );

const sameReceipt = Schema.toEquivalence(Schema.NullOr(WindowsSyncHelperReceipt));

/** Legacy receipts lack the original folder. No receipt may mean preparation never started. */
export const inspectRecordedWindowsSyncBinding = Effect.fnUntraced(function* (
  stateStore: PluginStateStore,
  app: AppRef,
  target: Pick<MountIdentity, "service" | "mountKey">,
  runningApi?: Api,
) {
  const mount = { appId: app.id, service: target.service, mountKey: target.mountKey };
  const receipt = yield* loadReceipt(stateStore, mount);
  const binding = receipt?.binding;
  if (binding !== undefined && binding.root !== app.root)
    return yield* Effect.fail(collision("sync app root"));
  // During interrupted removal either resource may disappear while the receipt stays unchanged.
  // Include the native observation when the scan already has a running engine.
  const observed =
    runningApi !== undefined && binding !== undefined && receipt?.phase === "removing"
      ? yield* inspectRemoval(runningApi, { ...mount, ...binding }, receipt, true)
      : undefined;
  return {
    supported: receipt === null || binding !== undefined,
    identity: sha256Hex(JSON.stringify([receipt, observed])),
  };
});

export const prepareRecordedWindowsSyncDisposal = Effect.fnUntraced(function* (
  api: DisposalApi,
  stateStore: PluginStateStore,
  ctx: ProviderErrorContext,
  app: AppRef,
  targets: ReadonlyArray<{
    readonly service: string;
    readonly mountKey: string;
    readonly volumeName: string;
  }>,
) {
  // Keep the receipt lock local to one target. Check the whole batch again after writer
  // teardown, then recheck each generation under the lock that covers its deletion.
  const check = (
    target: (typeof targets)[number],
    mode:
      | { readonly phase: "prepare" }
      | {
          readonly phase: "verify" | "execute";
          readonly receipt: Receipt | null;
          readonly hasVolume: boolean;
          readonly hasHelper: boolean;
        },
  ) => {
    const mount = { appId: app.id, service: target.service, mountKey: target.mountKey };
    return withReceiptLock(
      stateStore,
      mount,
      Effect.gen(function* () {
        const receipt = yield* loadReceipt(stateStore, mount);
        if (mode.phase !== "prepare" && !sameReceipt(receipt, mode.receipt))
          return yield* Effect.fail(collision("recorded sync generation"));
        if (receipt === null) {
          if ((yield* inspectVolume(api, target.volumeName)) !== undefined)
            return yield* Effect.fail(collision("recorded sync volume"));
          const rows = yield* listLabeledContainerRows(api, ctx, [`${APP_LABEL}=${app.id}`]);
          if (
            rows.some(
              ({ Labels }) =>
                Labels?.[APP_LABEL] !== app.id ||
                (Labels["dev.lando.sync.kind"] === "helper" &&
                  Labels["dev.lando.sync.service"] === target.service &&
                  Labels["dev.lando.sync.mount-key"] === target.mountKey),
            )
          ) {
            return yield* Effect.fail(collision("recorded sync helper"));
          }
          if (mode.phase === "execute") yield* api.verifyStorage;
          return { receipt, hasVolume: false, hasHelper: false, removedVolumes: 0 };
        }
        const { binding } = receipt;
        if (binding === undefined)
          return yield* Effect.fail(
            new ProviderUnavailableError({
              providerId: "lando",
              operation: "prepareRecordedFileSyncDisposal",
              message:
                "The sync receipt does not record the original project folder. Lando kept the copies and their journal.",
              remediation:
                "Run `lando apps:gc --prune` without --volumes or --purge, or retry `lando destroy --root <path> --keep-data` to keep the files.",
            }),
          );
        if (
          binding.root !== app.root ||
          !/^[a-f0-9]{64}$/u.test(receipt.volumeNonce) ||
          !/^[a-f0-9]{64}$/u.test(receipt.helperNonce)
        ) {
          return yield* Effect.fail(collision("recorded sync ownership"));
        }
        const spec = { ...mount, ...binding };
        if (identity(spec).volumeName !== target.volumeName)
          return yield* Effect.fail(collision("recorded sync volume"));
        const observed = yield* inspectRemoval(api, spec, receipt, true);
        const hasVolume = observed?.hasVolume === true;
        const hasHelper = observed?.id !== undefined;
        if (mode.phase !== "prepare" && ((!mode.hasVolume && hasVolume) || (!mode.hasHelper && hasHelper)))
          return yield* Effect.fail(collision("reappearing sync resource"));
        const removedVolumes =
          mode.phase === "execute" && observed !== undefined
            ? yield* executeRemoval(api, stateStore, spec, receipt, observed, true)
            : 0;
        return { receipt, hasVolume, hasHelper, removedVolumes };
      }),
    );
  };

  const prepared = yield* Effect.forEach(targets, (target) =>
    check(target, { phase: "prepare" }).pipe(
      Effect.map(({ receipt, hasVolume, hasHelper }) => ({ target, receipt, hasVolume, hasHelper })),
    ),
  );
  return Effect.gen(function* () {
    yield* api.verifyStorage;
    yield* Effect.forEach(prepared, ({ target, ...proof }) => check(target, { phase: "verify", ...proof }), {
      discard: true,
    });
    let count = 0;
    for (const { target, ...proof } of prepared) {
      const { removedVolumes } = yield* check(target, { phase: "execute", ...proof });
      count += removedVolumes;
    }
    return count;
  });
});
