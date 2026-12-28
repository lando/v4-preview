import { libpodLifecycleDialect, libpodPullDialect } from "@lando/container-runtime/dialect";
import type {
  EngineHttpRequest,
  EngineHttpResponse,
  PodmanApiClient,
} from "@lando/container-runtime/engine-api";
import { buildContainerRemoveRequest } from "@lando/container-runtime/engine-api";
import { parseImagePullFrame } from "@lando/container-runtime/image-pull";
import { withContainerSysctls } from "@lando/container-runtime/plan";
import { redactDetails, redactString, standaloneSecretsRedactor } from "@lando/container-runtime/redact";
import { mapFailures, orDieWithRole } from "@lando/sdk/command-result";
import { ProviderUnavailableError } from "@lando/sdk/errors";
import type { RetryPolicy } from "@lando/sdk/probe";
import { Duration, Effect, type Schema } from "effect";

const hostSecretsRedactor = () => standaloneSecretsRedactor({ ...process.env });

export const DEFAULT_BASE_IMAGE = "docker.io/library/alpine:3.20.3";
export const defaultSmokeRetryPolicy: RetryPolicy = {
  maxAttempts: 20,
  delay: Duration.millis(500),
  timeout: Duration.seconds(30),
};

export type SmokeOperation = "base-image" | "run" | "build" | "health" | "resource-limits";

export class ProviderLandoSmokeError extends ProviderUnavailableError {
  readonly smokeOperation: SmokeOperation;

  constructor(input: {
    readonly smokeOperation: SmokeOperation;
    readonly message: string;
    readonly remediation: string;
    readonly details?: Schema.Json;
    readonly cause?: unknown;
  }) {
    super({
      providerId: "lando",
      operation: "setup-smoke",
      message: input.message,
      remediation: input.remediation,
      ...(input.details === undefined
        ? {}
        : { details: redactDetails(input.details, hostSecretsRedactor()) }),
      ...(input.cause === undefined ? {} : { cause: input.cause }),
    });
    this.smokeOperation = input.smokeOperation;
  }
}

export interface SmokeProbeDeps {
  readonly podmanApi: PodmanApiClient;
  readonly baseImage?: string;
  readonly retryPolicy?: RetryPolicy;
  /** Verify `deploy.resources` mappings inside a container; set when the provider declares the knob. */
  readonly resourceLimits?: boolean;
  /**
   * The runtime service schedules healthchecks itself, so the health probe waits for it instead of
   * triggering the check, which proves the scheduling.
   */
  readonly scheduledHealth?: boolean;
}

export const smokeRemediation = (operation: SmokeOperation): string => {
  switch (operation) {
    case "base-image":
      return "Check registry connectivity and credentials, then rerun `lando setup --smoke`.";
    case "build":
      return "Check Podman storage and overlay configuration, then rerun `lando setup --smoke`.";
    case "health":
      return "Check container namespace, exec, and healthcheck support, then rerun `lando setup --smoke`.";
    case "run":
      return "Check the OCI runtime and cgroup configuration, then rerun `lando setup --smoke`.";
    case "resource-limits":
      return "Containers did not get their own cgroup limits. Run `lando doctor` to inspect where the managed runtime places containers; if the runtime still runs containers started before it moved to a delegated systemd user scope, run `lando poweroff`, then rerun `lando setup --smoke`.";
  }
};

export const smokeApiRequest = (
  deps: SmokeProbeDeps,
  operation: SmokeOperation,
  input: EngineHttpRequest,
): Effect.Effect<EngineHttpResponse, ProviderLandoSmokeError> => {
  if (deps.podmanApi.request === undefined) {
    return Effect.fail(
      new ProviderLandoSmokeError({
        smokeOperation: operation,
        message: "The Podman API client cannot perform setup smoke operations.",
        remediation: smokeRemediation(operation),
      }),
    );
  }
  return deps.podmanApi.request(input).pipe(
    mapFailures(
      (cause) =>
        new ProviderLandoSmokeError({
          smokeOperation: operation,
          message: `The provider-lando ${operation} smoke operation could not call the Podman API.`,
          remediation: smokeRemediation(operation),
          details: redactDetails(cause, hostSecretsRedactor()),
          cause,
        }),
    ),
  );
};

export const expectSmokeSuccess = (
  operation: SmokeOperation,
  response: EngineHttpResponse,
  message: string,
) =>
  response.status >= 200 && response.status < 300
    ? Effect.succeed(response)
    : Effect.fail(
        new ProviderLandoSmokeError({
          smokeOperation: operation,
          message,
          remediation: smokeRemediation(operation),
          details: redactDetails(response, hostSecretsRedactor()),
        }),
      );

export const smokeImageExists = (deps: SmokeProbeDeps, image: string, operation: SmokeOperation) =>
  smokeApiRequest(deps, operation, {
    method: "GET",
    path: `/images/${encodeURIComponent(image)}/json`,
  }).pipe(Effect.map((response) => response.status >= 200 && response.status < 300));

export const ensureSmokeBaseImage = Effect.fn("ProviderLando.ensureSmokeBaseImage")(function* (
  deps: SmokeProbeDeps,
  image: string,
): Effect.fn.Return<void, ProviderLandoSmokeError> {
  if (yield* smokeImageExists(deps, image, "base-image")) return;
  const response = yield* smokeApiRequest(deps, "base-image", {
    method: "POST",
    path: `/libpod/images/pull?reference=${encodeURIComponent(image)}`,
  });
  yield* expectSmokeSuccess("base-image", response, `Could not obtain smoke probe base image ${image}.`);
  if (yield* smokeImageExists(deps, image, "base-image")) return;
  // A pull that fails after Podman started to answer keeps its 200 and says why in the body.
  const reason = response.body
    .split("\n")
    .map((line) => parseImagePullFrame(line, libpodPullDialect))
    .find((frame) => frame.kind === "error")?.message;
  return yield* Effect.fail(
    new ProviderLandoSmokeError({
      smokeOperation: "base-image",
      message:
        reason === undefined
          ? `Podman did not resolve smoke probe base image ${image} after pulling it.`
          : redactString(`Could not pull smoke probe base image ${image}: ${reason}`, hostSecretsRedactor()),
      remediation: smokeRemediation("base-image"),
      details: { image },
    }),
  );
});

export const removeSmokeResource = (
  deps: SmokeProbeDeps,
  operation: "run" | "build" | "health" | "resource-limits",
  path: `/${string}`,
) => smokeApiRequest(deps, operation, { method: "DELETE", path }).pipe(Effect.ignore);

export const acquireSmokeContainer = (
  deps: SmokeProbeDeps,
  input: {
    readonly operation: "run" | "health" | "resource-limits";
    readonly name: string;
    readonly body: Readonly<Record<string, unknown>> & {
      readonly HostConfig?: Readonly<Record<string, unknown>> & {
        readonly NetworkMode?: string;
        readonly Sysctls?: Readonly<Record<string, string>>;
      };
    };
  },
) =>
  Effect.acquireRelease(
    smokeApiRequest(deps, input.operation, {
      method: "POST",
      path: `/containers/create?name=${encodeURIComponent(input.name)}`,
      body: {
        ...input.body,
        HostConfig: withContainerSysctls("libpod", {
          ...input.body.HostConfig,
          LogConfig: libpodLifecycleDialect.defaultLogConfig,
        }),
      },
    }).pipe(
      Effect.flatMap((response) =>
        expectSmokeSuccess(
          input.operation,
          response,
          `Podman could not create the ${input.operation} smoke container.`,
        ),
      ),
      Effect.as(input.name),
    ),
    (container) =>
      smokeApiRequest(deps, input.operation, buildContainerRemoveRequest(container)).pipe(
        Effect.flatMap((response) => {
          switch (response.status) {
            case 200:
            case 204:
            case 404:
              return Effect.void;
            default:
              return Effect.fail(
                new ProviderLandoSmokeError({
                  smokeOperation: input.operation,
                  message: `Podman could not remove the ${input.operation} smoke container.`,
                  remediation: smokeRemediation(input.operation),
                  details: { status: response.status },
                }),
              );
          }
        }),
        orDieWithRole("cleanup"),
      ),
  );

export const startSmokeContainer = (
  deps: SmokeProbeDeps,
  operation: "run" | "health" | "resource-limits",
  name: string,
) =>
  smokeApiRequest(deps, operation, {
    method: "POST",
    path: `/containers/${encodeURIComponent(name)}/start`,
  }).pipe(
    Effect.flatMap((response) =>
      expectSmokeSuccess(operation, response, `Podman could not start the ${operation} smoke container.`),
    ),
    Effect.asVoid,
  );

export const parseSmokeExitCode = (body: string): number | undefined => {
  try {
    const value = JSON.parse(body) as unknown;
    if (typeof value === "number") return value;
    if (typeof value !== "object" || value === null || !("StatusCode" in value)) return undefined;
    return typeof value.StatusCode === "number" ? value.StatusCode : undefined;
  } catch (cause) {
    if (cause instanceof SyntaxError) return undefined;
    throw cause;
  }
};

const writeTarField = (buffer: Uint8Array, offset: number, length: number, value: string): void => {
  buffer.set(new TextEncoder().encode(value).slice(0, length), offset);
};

export const smokeBuildContext = (baseImage: string): AsyncIterable<Uint8Array> => {
  const contents = new TextEncoder().encode(`FROM ${baseImage}\n`);
  const output = new Uint8Array(512 + Math.ceil(contents.length / 512) * 512 + 1024);
  writeTarField(output, 0, 100, "Dockerfile");
  writeTarField(output, 100, 8, "0000644\0");
  writeTarField(output, 108, 8, "0000000\0");
  writeTarField(output, 116, 8, "0000000\0");
  writeTarField(output, 124, 12, `${contents.length.toString(8).padStart(11, "0")}\0`);
  writeTarField(output, 136, 12, "00000000000\0");
  output.fill(32, 148, 156);
  output[156] = "0".charCodeAt(0);
  writeTarField(output, 257, 6, "ustar\0");
  writeTarField(output, 263, 2, "00");
  const checksum = output.slice(0, 512).reduce((sum, byte) => sum + byte, 0);
  writeTarField(output, 148, 8, `${checksum.toString(8).padStart(6, "0")}\0 `);
  output.set(contents, 512);
  return {
    async *[Symbol.asyncIterator]() {
      yield output;
    },
  };
};

export const parseSmokeHealth = (body: string): "healthy" | "starting" | "unhealthy" | "invalid" => {
  try {
    const value = JSON.parse(body) as unknown;
    if (typeof value !== "object" || value === null || !("State" in value)) return "invalid";
    const state = value.State;
    if (typeof state !== "object" || state === null || !("Health" in state)) return "invalid";
    const health = state.Health;
    if (typeof health !== "object" || health === null || !("Status" in health)) return "invalid";
    const status = health.Status;
    return status === "healthy" || status === "starting" || status === "unhealthy" ? status : "invalid";
  } catch (cause) {
    if (cause instanceof SyntaxError) return "invalid";
    throw cause;
  }
};
