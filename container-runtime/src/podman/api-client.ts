import { createConnection } from "node:net";
import { normalizeNamedPipePath } from "@lando/sdk/engine-placement";
import { ProviderCapabilityError, ProviderUnavailableError } from "@lando/sdk/errors";
import { Effect } from "effect";

import {
  type EngineHttpRequest,
  type EngineHttpResponse,
  type PodmanApiClient,
  type ProviderErrorContext,
  isSuccessStatus,
} from "../engine-api.ts";
import { engineByteStream } from "../engine-byte-stream.ts";
import { engineApiFailure } from "../engine-errors.ts";
import { tryParseJson } from "../engine-json.ts";
import { ENGINE_PING_REQUEST, makeEngineLiveness, whileEngineAnswers } from "../engine-liveness.ts";
import { redactResponseDetails, redactString, redactorFor } from "../redact.ts";
import {
  type SocketHttpConnection,
  connectSocket,
  makeSocketHttpClient,
  socketHttpConnection,
} from "../transport.ts";

export const LIBPOD_API_PREFIX = "/v6.0.0" as const;

export const isNamedPipeEndpoint = (endpoint: string): boolean =>
  endpoint.startsWith("npipe:") || endpoint.startsWith("\\\\.\\pipe\\");

const connect = async (endpoint: string, signal?: AbortSignal): Promise<SocketHttpConnection> => {
  const socket = createConnection({ path: normalizeNamedPipePath(endpoint) });
  await connectSocket(socket, signal);
  return socketHttpConnection(socket);
};

const unavailableStatus = (
  ctx: ProviderErrorContext,
  operation: string,
  message: string,
  response: EngineHttpResponse,
): ProviderUnavailableError =>
  new ProviderUnavailableError({
    providerId: ctx.providerId,
    operation,
    message,
    details: redactResponseDetails(response, redactorFor(ctx)),
    remediation: ctx.remediation,
  });

export const makePodmanApiClient = (endpoint: string, ctx: ProviderErrorContext): PodmanApiClient => {
  const clientFor = (apiPrefix: string) =>
    makeSocketHttpClient({
      apiPrefix,
      operation: "podman-api",
      connect: (signal) => connect(endpoint, signal),
    });
  const client = clientFor(LIBPOD_API_PREFIX);
  const liveness = makeEngineLiveness({
    engine: "Podman",
    endpoint,
    ping: (signal) => clientFor("").request({ ...ENGINE_PING_REQUEST, signal }),
  });
  const request = (input: EngineHttpRequest) =>
    whileEngineAnswers(
      Effect.tryPromise({
        try: (signal) =>
          client.request({
            ...input,
            signal: input.signal === undefined ? signal : AbortSignal.any([input.signal, signal]),
          }),
        catch: (cause) => engineApiFailure(ctx, "podman-api", input, cause),
      }),
      liveness,
      ctx,
      input,
    );
  const stream = (input: EngineHttpRequest) =>
    engineByteStream(
      input,
      client.stream,
      (cause) => engineApiFailure(ctx, "podman-api", input, cause),
      (head) => whileEngineAnswers(head, liveness, ctx, input),
    );
  const infoRequest = { method: "GET", path: "/libpod/info" } as const;
  const pingRequest = { method: "GET", path: "/libpod/_ping" } as const;

  return {
    execAttachNeedsInspectCompletion: isNamedPipeEndpoint(endpoint),
    request,
    stream,
    info: request(infoRequest).pipe(
      Effect.flatMap((response) =>
        isSuccessStatus(response.status)
          ? Effect.succeed(response.body)
          : Effect.fail(
              unavailableStatus(
                ctx,
                "capabilities",
                `Podman API info request failed with HTTP ${response.status}.`,
                response,
              ),
            ),
      ),
      Effect.flatMap((body) =>
        tryParseJson(
          body,
          (cause) =>
            new ProviderCapabilityError({
              providerId: ctx.providerId,
              operation: "capabilities",
              message: "Podman API returned malformed JSON — could not parse info response.",
              capability: "podman-info",
              requiredValue: "valid JSON Podman API info response",
              actualValue: redactString(body, redactorFor(ctx)),
              remediation: ctx.remediation,
              cause,
            }),
        ),
      ),
    ),
    ping: request(pingRequest).pipe(
      Effect.flatMap((response) =>
        isSuccessStatus(response.status)
          ? Effect.void
          : Effect.fail(
              unavailableStatus(
                ctx,
                "capabilities",
                `Podman API ping request failed with HTTP ${response.status}.`,
                response,
              ),
            ),
      ),
    ),
  };
};
