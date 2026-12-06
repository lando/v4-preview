import {
  VOLUME_OWNER_LABEL,
  VOLUME_SELECTOR_LABEL,
  volumeCreationFact,
  volumeCreationLabels,
} from "@lando/container-runtime/data-plane";
import { dockerPullDialect } from "@lando/container-runtime/dialect";
import {
  type EngineApiClient,
  type EngineHttpRequest,
  buildContainerRemoveRequest,
} from "@lando/container-runtime/engine-api";
import { pullImage } from "@lando/container-runtime/image-pull";
import { AGENT_SESSION_LABEL } from "@lando/container-runtime/labels";
import { mapFailures, orDieWithRole } from "@lando/sdk/command-result";
import { ProviderUnavailableError } from "@lando/sdk/errors";
import { runProbe } from "@lando/sdk/probe";
import { type AgentSocketBridgeInput, type AgentSocketBridgeResult, ProviderId } from "@lando/sdk/schema";
import { Duration, Effect, Match, Option, Schema, type Scope } from "effect";

export const AGENT_RELAY_IMAGE =
  "alpine/socat@sha256:24220ef2c80a2a421ea08e4624488e985330c421b6aa3329bae14b0933a1d403";

const failure = (message: string, cause?: unknown) =>
  new ProviderUnavailableError({
    providerId: "docker",
    operation: "openAgentSocketBridge",
    message,
    cause,
    remediation:
      "Provide the canonical app root and an authenticated loopback TCP broker; run `lando doctor --provider=docker` and retry.",
  });
const Identifier = Schema.fromJsonString(Schema.Struct({ Id: Schema.NonEmptyString }));
const ExecStatus = Schema.fromJsonString(
  Schema.Struct({ Running: Schema.Boolean, ExitCode: Schema.NullOr(Schema.Int) }),
);

const LabelRecord = Schema.NullOr(Schema.Record(Schema.String, Schema.String));
const VolumeInspect = Schema.fromJsonString(Schema.Struct({ Labels: Schema.optionalKey(LabelRecord) }));
const ContainerInspect = Schema.fromJsonString(
  Schema.Struct({
    Config: Schema.optionalKey(Schema.Struct({ Labels: Schema.optionalKey(LabelRecord) })),
  }),
);
type RelayPresence = "absent" | "owned" | "foreign";

const ownedRelayLabels = (
  labels: Readonly<Record<string, string>> | null | undefined,
  expected: Readonly<Record<string, string>>,
): boolean => {
  if (labels === undefined || labels === null) return false;
  const session = labels[AGENT_SESSION_LABEL];
  const owner = expected[VOLUME_OWNER_LABEL];
  const selector = expected[VOLUME_SELECTOR_LABEL];
  return (
    session !== undefined &&
    session.length > 0 &&
    owner !== undefined &&
    selector !== undefined &&
    labels[VOLUME_OWNER_LABEL] === owner &&
    labels[VOLUME_SELECTOR_LABEL] === selector
  );
};

const relayPresence = (
  response: { readonly status: number; readonly body: string },
  expected: Readonly<Record<string, string>>,
  readLabels: (body: string) => Option.Option<Readonly<Record<string, string>> | null | undefined>,
): RelayPresence | "unavailable" => {
  if (response.status === 404) return "absent";
  if (response.status !== 200) return "unavailable";
  const labels = readLabels(response.body);
  if (Option.isNone(labels)) return "foreign";
  return ownedRelayLabels(labels.value, expected) ? "owned" : "foreign";
};

export const makeDockerDesktopAgentSocketBridge = (options: {
  readonly api: EngineApiClient;
  readonly hostGateway: string;
  readonly relayImage: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
}) =>
  Effect.fn("RuntimeProvider.openAgentSocketBridge")(function* (
    input: AgentSocketBridgeInput,
  ): Effect.fn.Return<AgentSocketBridgeResult, ProviderUnavailableError, Scope.Scope> {
    const upstream = yield* Match.value(input.upstream).pipe(
      Match.tag("unix", () =>
        Effect.fail(failure("Docker Desktop requires an authenticated loopback TCP upstream.")),
      ),
      Match.tag("loopback-tcp", (tcp) => Effect.succeed(tcp)),
      Match.exhaustive,
    );
    if (!upstream.token || upstream.token.includes("\0")) {
      return yield* Effect.fail(failure("Docker Desktop requires a broker authentication token."));
    }
    if (
      !/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/u.test(input.socketName) ||
      !/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/u.test(input.appId) ||
      !/^[a-zA-Z0-9.-]+$/u.test(options.hostGateway)
    ) {
      return yield* Effect.fail(failure("Invalid agent relay resource name or host gateway."));
    }
    const apiRequest = options.api.request;
    if (apiRequest === undefined) return yield* Effect.fail(failure("Docker API requests are unavailable."));
    const request = (req: EngineHttpRequest) =>
      apiRequest(req).pipe(
        Effect.timeoutOrElse({
          duration: Duration.seconds(15),
          orElse: () => Effect.fail((() => failure("Docker agent relay request timed out."))()),
        }),
        mapFailures((cause) => failure("Docker agent relay API request failed.", cause)),
      );
    const checked = (req: EngineHttpRequest) =>
      request(req).pipe(
        Effect.flatMap((response) =>
          response.status >= 200 && response.status < 300
            ? Effect.succeed(response)
            : Effect.fail(failure("Docker rejected an agent relay request.")),
        ),
      );
    const volume = `lando-agent-${input.kind}-${input.appId}`;
    const containerName = `lando-agent-relay-${input.kind}-${input.appId}`;
    const labels = {
      ...volumeCreationLabels(
        { id: input.appId, root: input.appRoot, provider: ProviderId.make("docker"), extensions: {} },
        { name: volume, scope: "app", kind: "data" },
      ),
      [AGENT_SESSION_LABEL]: input.sessionId,
    };
    const volumeLabels = (body: string) =>
      Option.map(Schema.decodeUnknownOption(VolumeInspect)(body), (value) => value.Labels);
    const containerLabels = (body: string) =>
      Option.map(Schema.decodeUnknownOption(ContainerInspect)(body), (value) => value.Config?.Labels);
    const requirePresence = (
      response: { readonly status: number; readonly body: string },
      readLabels: (body: string) => Option.Option<Readonly<Record<string, string>> | null | undefined>,
    ) => {
      const presence = relayPresence(response, labels, readLabels);
      return presence === "unavailable"
        ? Effect.fail(failure("Docker rejected an agent relay request."))
        : Effect.succeed(presence);
    };
    const volumeState = yield* requirePresence(
      yield* request({ method: "GET", path: `/volumes/${encodeURIComponent(volume)}` }),
      volumeLabels,
    );
    const containerState = yield* requirePresence(
      yield* request({ method: "GET", path: `/containers/${encodeURIComponent(containerName)}/json` }),
      containerLabels,
    );
    if (volumeState === "foreign" || containerState === "foreign") {
      return yield* Effect.fail(
        failure("The agent relay volume already exists or ownership could not be proven."),
      );
    }
    if (containerState === "owned") {
      yield* checked(buildContainerRemoveRequest(containerName));
    }
    if (volumeState === "owned") {
      yield* checked({ method: "DELETE", path: `/volumes/${encodeURIComponent(volume)}` });
    }
    const socket = `/run/lando/agent/${input.socketName}`;
    yield* Effect.acquireRelease(
      checked({ method: "POST", path: "/volumes/create", body: { Name: volume, Labels: labels } }).pipe(
        Effect.flatMap((response) =>
          volumeCreationFact({ body: response.body, name: volume, labels }).length === 1
            ? Effect.void
            : Effect.fail(failure("The agent relay volume already exists or ownership could not be proven.")),
        ),
      ),
      () =>
        request({ method: "DELETE", path: `/volumes/${encodeURIComponent(volume)}` }).pipe(
          Effect.flatMap((response) =>
            response.status === 200 || response.status === 204 || response.status === 404
              ? Effect.void
              : Effect.fail(failure("Could not remove the Docker agent relay volume.")),
          ),
          orDieWithRole("cleanup"),
        ),
    );
    const createRequest: EngineHttpRequest = {
      method: "POST",
      path: `/containers/create?name=${encodeURIComponent(containerName)}`,
      body: {
        Image: options.relayImage,
        Entrypoint: ["socat"],
        Env: [`LANDO_AGENT_TOKEN=${upstream.token}`],
        Labels: labels,
        Cmd: [
          `UNIX-LISTEN:${socket},fork,unlink-early,mode=666`,
          `SYSTEM:{ printf %s "$LANDO_AGENT_TOKEN"; cat; } | socat - TCP:${options.hostGateway}:${upstream.port}`,
        ],
        HostConfig: {
          Binds: [`${volume}:/run/lando/agent`],
          ExtraHosts: [`${options.hostGateway}:host-gateway`],
          LogConfig: { Type: "none" },
        },
      },
    };
    const container = yield* Effect.acquireRelease(
      Effect.gen(function* () {
        const initial = yield* request(createRequest);
        if (initial.status === 404) {
          yield* pullImage(options.api, options.relayImage, {
            ctx: {
              providerId: "docker",
              remediation: "Pull the agent relay image and retry.",
              env: { ...(options.env ?? process.env) },
            },
            dialect: dockerPullDialect,
          }).pipe(mapFailures((cause) => failure("Could not pull the Docker agent relay image.", cause)));
        }
        const response = initial.status === 404 ? yield* checked(createRequest) : initial;
        if (response.status !== 201)
          return yield* Effect.fail(failure("Could not create the Docker agent relay container."));
        return yield* Schema.decodeUnknownEffect(Identifier)(response.body).pipe(
          Effect.map((value) => value.Id),
          mapFailures(() => failure("Docker returned an invalid relay container identifier.")),
        );
      }),
      (id) =>
        request({ method: "POST", path: `/containers/${encodeURIComponent(id)}/stop?t=1` }).pipe(
          Effect.flatMap((response) =>
            response.status === 204 || response.status === 304 || response.status === 404
              ? Effect.void
              : Effect.fail(failure("Could not stop the Docker agent relay container.")),
          ),
          orDieWithRole("cleanup"),
          Effect.ensuring(
            request(buildContainerRemoveRequest(id)).pipe(
              Effect.flatMap((response) =>
                response.status === 200 || response.status === 204 || response.status === 404
                  ? Effect.void
                  : Effect.fail(failure("Could not remove the Docker agent relay container.")),
              ),
              orDieWithRole("cleanup"),
            ),
          ),
        ),
    );
    yield* checked({ method: "POST", path: `/containers/${encodeURIComponent(container)}/start` });
    const ready = yield* runProbe(
      {
        id: "docker-agent-socket",
        policy: { maxAttempts: 50, delay: Duration.millis(100), timeout: Duration.seconds(10) },
      },
      Effect.gen(function* () {
        // Read-only readiness probe: POSTs /exec directly and bypasses the shared
        // exec path, so it does not receive umask compensation.
        const created = yield* checked({
          method: "POST",
          path: `/containers/${encodeURIComponent(container)}/exec`,
          body: { Cmd: ["test", "-S", socket], AttachStdout: false, AttachStderr: false },
        });
        const exec = yield* Schema.decodeUnknownEffect(Identifier)(created.body);
        const execId = encodeURIComponent(exec.Id);
        yield* checked({
          method: "POST",
          path: `/exec/${execId}/start`,
          body: { Detach: false, Tty: false },
        });
        const response = yield* checked({ method: "GET", path: `/exec/${execId}/json` });
        const status = yield* Schema.decodeUnknownEffect(ExecStatus)(response.body);
        if (status.Running || status.ExitCode !== 0)
          return yield* Effect.fail(failure("Agent relay socket is not ready."));
      }),
    ).pipe(mapFailures(() => failure("Docker agent relay readiness probe failed.")));
    if (ready.outcome !== "green")
      return yield* Effect.fail(failure("Docker agent relay socket did not become ready."));
    return { _tag: "volume", volume };
  });
