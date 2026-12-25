import { randomUUID } from "node:crypto";
import type { ServerHttp2Session, ServerHttp2Stream } from "node:http2";
import { duplexPair } from "node:stream";
import { type ProviderInternalError, ProviderUnavailableError } from "@lando/sdk/errors";
import { Deferred, Effect, Stream } from "effect";

import type { ContainerBuildHttpApi } from "./image-build-http.ts";

const HEALTH_CHECK = "/grpc.health.v1.Health/Check";
/** A gRPC frame holding `HealthCheckResponse { status: SERVING }`. */
const SERVING = Uint8Array.of(0, 0, 0, 0, 2, 0x08, 0x01);
const GRPC_OK = "0";
const GRPC_UNIMPLEMENTED = "12";

const answer = (call: ServerHttp2Stream, method: string | undefined): void => {
  // The engine resets calls it no longer needs.
  call.on("error", () => undefined);
  const head = { ":status": 200, "content-type": "application/grpc" };
  if (method !== HEALTH_CHECK) {
    call.respond({ ...head, "grpc-status": GRPC_UNIMPLEMENTED }, { endStream: true });
    return;
  }
  call.respond(head, { waitForTrailers: true });
  call.on("wantTrailers", () => call.sendTrailers({ "grpc-status": GRPC_OK }));
  call.end(SERVING);
};

/**
 * Runs `use` with the ID of a BuildKit client session. Without one, an engine that keeps images outside
 * containerd refuses every base image and `# syntax=` frontend it does not hold: "no active sessions".
 *
 * A session is an HTTP/2 connection on which the engine is the gRPC client. Lando offers no credentials,
 * secrets, or SSH agent, and says so by answering every call but the health check with `UNIMPLEMENTED`;
 * BuildKit then pulls anonymously.
 */
export const withBuildSession = <A, E, R>(
  input: { readonly providerId: string; readonly stream: NonNullable<ContainerBuildHttpApi["stream"]> },
  use: (sessionId: string) => Effect.Effect<A, E, R>,
): Effect.Effect<A, E | ProviderUnavailableError | ProviderInternalError, R> =>
  Effect.scoped(
    Effect.gen(function* () {
      const id = randomUUID();
      const { performServerHandshake } = yield* Effect.promise(() => import("node:http2"));
      const [engine] = yield* Effect.acquireRelease(
        Effect.sync((): readonly [ReturnType<typeof duplexPair>[number], ServerHttp2Session] => {
          const [engineSide, landoSide] = duplexPair();
          engineSide.on("error", () => undefined);
          const session = performServerHandshake(landoSide);
          session.on("error", () => undefined);
          session.on("stream", (call, headers) => answer(call, headers[":path"]));
          return [engineSide, session];
        }),
        ([engineSide, session]) =>
          Effect.sync(() => {
            session.destroy();
            engineSide.destroy();
          }),
      );
      const opened = yield* Deferred.make<void, ProviderUnavailableError | ProviderInternalError>();
      yield* input
        .stream({
          method: "POST",
          path: "/session",
          headers: {
            Connection: "Upgrade",
            Upgrade: "h2c",
            "X-Docker-Expose-Session-Uuid": id,
            "X-Docker-Expose-Session-Name": "lando",
          },
          stdin: engine,
          onResponseHead: () => void Deferred.doneUnsafe(opened, Effect.void),
        })
        .pipe(
          Stream.runForEach((chunk) => Effect.sync(() => void engine.write(chunk))),
          Effect.andThen(
            Effect.fail(
              new ProviderUnavailableError({
                providerId: input.providerId,
                operation: "buildArtifact",
                message: "The container engine closed the build session.",
                remediation: "Run the command again; if it persists, restart Docker.",
              }),
            ),
          ),
          // Once open, a lost session matters only to a build that still needs it, which then fails itself.
          Effect.catchCause((cause) => Deferred.failCause(opened, cause)),
          Effect.forkScoped,
        );
      yield* Deferred.await(opened);
      return yield* use(id);
    }),
  );
