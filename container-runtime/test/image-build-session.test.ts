import { expect, test } from "bun:test";
import { connect } from "node:http2";
import { duplexPair } from "node:stream";
import type { ContainerBuildHttpRequest } from "@lando/container-runtime/image-build";
import { ProviderUnavailableError } from "@lando/sdk/errors";
import { Effect, Stream } from "effect";
import { withBuildSession } from "../src/image-build-session.ts";

/** An engine that upgrades `POST /session` and then calls Lando over HTTP/2, as BuildKit does. */
const fakeEngine = () => {
  const requests: ContainerBuildHttpRequest[] = [];
  const [engineSide, wire] = duplexPair();
  const closed = Promise.withResolvers<void>();
  const stream = (request: ContainerBuildHttpRequest) => {
    requests.push(request);
    void (async () => {
      for await (const chunk of request.stdin ?? []) wire.write(chunk);
    })().then(closed.resolve, closed.resolve);
    request.onResponseHead?.();
    return Stream.fromAsyncIterable<Uint8Array, ProviderUnavailableError>(
      wire,
      (cause) =>
        new ProviderUnavailableError({
          providerId: "docker",
          operation: "test",
          message: String(cause),
          remediation: "retry",
        }),
    );
  };
  const call = async (path: string, body: Uint8Array) => {
    const client = connect("http://lando", { createConnection: () => engineSide });
    const request = client.request({
      ":method": "POST",
      ":path": path,
      "content-type": "application/grpc",
      te: "trailers",
    });
    const status = Promise.withResolvers<unknown>();
    request.on(
      "response",
      (headers) => headers["grpc-status"] !== undefined && status.resolve(headers["grpc-status"]),
    );
    request.on("trailers", (headers) => status.resolve(headers["grpc-status"]));
    request.end(body);
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk);
    return { status: await status.promise, body: [...Buffer.concat(chunks)] };
  };
  return { stream, requests, call, closed: closed.promise };
};

const emptyMessage = new Uint8Array(5);

test.each([
  ["reports itself healthy", "/grpc.health.v1.Health/Check", { status: "0", body: [0, 0, 0, 0, 2, 8, 1] }],
  ["offers no registry credentials", "/moby.filesync.v1.Auth/Credentials", { status: "12", body: [] }],
])("a build session %s", async (_, path, answer) => {
  const engine = fakeEngine();

  const result = await Effect.runPromise(
    withBuildSession({ providerId: "docker", stream: engine.stream }, (id) =>
      Effect.promise(async () => ({ id, answer: await engine.call(path, emptyMessage) })),
    ),
  );

  expect(result.answer).toEqual(answer);
  expect(engine.requests[0]?.path).toBe("/session");
  expect(engine.requests[0]?.headers?.["X-Docker-Expose-Session-Uuid"]).toBe(result.id);
  // Finishing the build ends the connection.
  await engine.closed;
});

test("a refused session fails the build without starting it", async () => {
  const refusal = new ProviderUnavailableError({
    providerId: "docker",
    operation: "docker-api",
    message: "refused",
    remediation: "retry",
  });
  let started = false;

  const failure = await Effect.runPromise(
    Effect.flip(
      withBuildSession({ providerId: "docker", stream: () => Stream.fail(refusal) }, () =>
        Effect.sync(() => {
          started = true;
        }),
      ),
    ),
  );

  expect(failure).toEqual(refusal);
  expect(started).toBe(false);
});
