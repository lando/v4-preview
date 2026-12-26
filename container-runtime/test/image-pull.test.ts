import { describe, expect, spyOn, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { type Socket, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inspect } from "node:util";
import { ProviderConfigError, ProviderInternalError, ProviderUnavailableError } from "@lando/sdk/errors";
import { type ImagePullProgressEvent, LandoEvent as LandoEventSchema } from "@lando/sdk/events";
import { DateTime, Effect, Exit, Schema, Stream } from "effect";
import type { PullDialect } from "../src/dialect.ts";
import { dockerPullDialect, libpodPullDialect, parseImageReference } from "../src/dialect.ts";
import type {
  EngineHttpApi,
  EngineHttpRequest,
  EngineHttpResponse,
  ProviderErrorContext,
} from "../src/engine-api.ts";
import type { PullFailureKind } from "../src/image-pull.ts";
import {
  buildImagePullRequest,
  classifyPullFailure,
  parseImagePullFrame,
  pullImage,
} from "../src/image-pull.ts";
import { makePodmanApiClient } from "../src/podman/api-client.ts";
import { ContainerTransportError } from "../src/transport.ts";

const dockerCtx = {
  providerId: "docker",
  remediation: "Run `lando doctor --provider=docker` and retry.",
  env: {},
} as const;
const landoCtx = {
  providerId: "lando",
  remediation: "Run `lando doctor` and retry.",
  env: {},
} as const;
const encoder = new TextEncoder();
const bytes = (text: string): Uint8Array => encoder.encode(text);
const unsafeText = "s3cr3tPass";
const encodedUnsafeText = encodeURIComponent(unsafeText);

type DialectCase = readonly [name: string, dialect: PullDialect];
const dialects: ReadonlyArray<DialectCase> = [
  ["docker", dockerPullDialect],
  ["libpod", libpodPullDialect],
];

const inspectSuccess = (reference: string): EngineHttpResponse => ({
  status: 200,
  body: JSON.stringify({ RepoDigests: [`${reference}@sha256:test`] }),
});

const withClosingSocket = async <T>(
  run: (socketPath: string) => Promise<T>,
  respond: (socket: Socket) => void = (socket) => socket.end(),
): Promise<T> => {
  const dir = await mkdtemp(join(tmpdir(), "lando-container-runtime-pull-"));
  const socketPath = join(dir, "podman.sock");
  const connections = new Set<Socket>();
  const server = createServer((socket) => {
    connections.add(socket);
    socket.once("close", () => connections.delete(socket));
    respond(socket);
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, resolve);
  });
  try {
    return await run(socketPath);
  } finally {
    for (const socket of connections) socket.destroy();
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error === undefined ? resolve() : reject(error)));
    });
    await rm(dir, { recursive: true, force: true });
  }
};

const runStreamPull = async (
  dialect: PullDialect,
  reference: string,
  chunks: ReadonlyArray<Uint8Array>,
  streamFactory?: (
    input: ReadonlyArray<Uint8Array>,
  ) => Stream.Stream<Uint8Array, ProviderUnavailableError | ProviderInternalError>,
) => {
  const events: ImagePullProgressEvent[] = [];
  const requests: EngineHttpRequest[] = [];
  const api: EngineHttpApi = {
    stream: (request) => {
      requests.push(request);
      return streamFactory === undefined ? Stream.fromIterable(chunks) : streamFactory(chunks);
    },
    request: (request) => {
      requests.push(request);
      return Effect.succeed(inspectSuccess(reference));
    },
  };
  const exit = await Effect.runPromiseExit(
    pullImage(api, reference, {
      ctx: dialect === dockerPullDialect ? dockerCtx : landoCtx,
      dialect,
      publish: (event) =>
        Effect.sync(() => {
          events.push(event);
        }),
    }),
  );
  return { events, exit, requests };
};

describe.each(dialects)("%s image pull dialect", (_name, dialect) => {
  test("returns the pulled ref when the stream client has no request transport", async () => {
    const reference = "alpine:3.20";
    const api: EngineHttpApi = {
      stream: () => Stream.fromIterable([bytes('{"status":"Pull complete"}\n')]),
    };
    const result = await Effect.runPromise(pullImage(api, reference, { ctx: dockerCtx, dialect }));
    expect(result).toEqual({ ref: reference });
  });

  test.each(["missing", "never", "always"] as const)(
    "reports the requested digest among multiple RepoDigests for %s",
    async (policy) => {
      // Given
      const digest = `sha256:${"a".repeat(64)}`;
      const reference = `team/helper@${digest}`;
      const api: EngineHttpApi = {
        request: () =>
          Effect.succeed({
            status: 200,
            body: JSON.stringify({ RepoDigests: [`team/helper@sha256:${"b".repeat(64)}`, reference] }),
          }),
        stream: () => Stream.empty,
      };
      // When
      const result = await Effect.runPromise(pullImage(api, reference, { ctx: dockerCtx, dialect, policy }));
      // Then
      expect(result).toEqual({ ref: reference, digest });
    },
  );

  test.each(["missing", "never"] as const)("reuses local images for %s", async (policy) => {
    // Given
    const reference = "docker.io/library/alpine:3.20";
    const requests: EngineHttpRequest[] = [];
    const events: ImagePullProgressEvent[] = [];
    const api: EngineHttpApi = {
      request: (request) => {
        requests.push(request);
        return Effect.succeed(inspectSuccess(reference));
      },
      stream: (request) => {
        requests.push(request);
        return Stream.fromIterable([bytes('{"status":"Pull complete"}\n')]);
      },
    };

    // When
    const result = await Effect.runPromise(
      pullImage(api, reference, {
        ctx: dockerCtx,
        dialect,
        policy,
        publish: (event) =>
          Effect.sync(() => {
            events.push(event);
          }),
      }),
    );

    // Then
    expect(requests).toEqual([
      {
        method: "GET",
        path: `${dialect === dockerPullDialect ? "" : "/libpod"}/images/${encodeURIComponent(reference)}/json`,
      },
    ]);
    expect(result).toEqual({ ref: reference, digest: "sha256:test" });
    expect(events).toEqual([]);
  });

  test("fails without pulling when policy is never and local inspect returns 404", async () => {
    // Given
    const reference = "alpine:3.20";
    const requests: EngineHttpRequest[] = [];
    const api: EngineHttpApi = {
      request: (request) => {
        requests.push(request);
        return Effect.succeed({ status: 404, body: "{}" });
      },
      stream: (request) => {
        requests.push(request);
        return Stream.empty;
      },
    };

    // When
    const failure = await Effect.runPromise(
      pullImage(api, reference, { ctx: dockerCtx, dialect, policy: "never" }).pipe(Effect.flip),
    );

    // Then
    expect(failure).toBeInstanceOf(ProviderUnavailableError);
    expect(failure.operation).toBe("pullArtifact");
    expect(failure.message).toContain(reference);
    expect(failure.remediation).toContain("remove pull_policy: never");
    expect(requests).toEqual([
      {
        method: "GET",
        path: `${dialect === dockerPullDialect ? "" : "/libpod"}/images/${encodeURIComponent(reference)}/json`,
      },
    ]);
  });

  test("pulls when policy is missing and local inspect returns 404", async () => {
    // Given
    const reference = "alpine:3.20";
    const requests: EngineHttpRequest[] = [];
    let inspections = 0;
    const api: EngineHttpApi = {
      request: (request) => {
        requests.push(request);
        inspections += 1;
        return Effect.succeed(inspections === 1 ? { status: 404, body: "{}" } : inspectSuccess(reference));
      },
      stream: (request) => {
        requests.push(request);
        return Stream.empty;
      },
    };

    // When
    const result = await Effect.runPromise(
      pullImage(api, reference, { ctx: dockerCtx, dialect, policy: "missing" }),
    );

    // Then
    const inspectRequest: EngineHttpRequest = {
      method: "GET",
      path: `${dialect === dockerPullDialect ? "" : "/libpod"}/images/${encodeURIComponent(reference)}/json`,
    };
    expect(requests).toEqual([inspectRequest, dialect.request(reference), inspectRequest]);
    expect(result).toEqual({ ref: reference, digest: "sha256:test" });
  });

  test.each(["always", undefined] as const)("pulls before any inspect when policy is %s", async (policy) => {
    // Given
    const reference = "alpine:3.20";
    const requests: EngineHttpRequest[] = [];
    const api: EngineHttpApi = {
      request: (request) => {
        requests.push(request);
        return Effect.succeed(inspectSuccess(reference));
      },
      stream: (request) => {
        requests.push(request);
        return Stream.empty;
      },
    };

    // When
    await Effect.runPromise(
      pullImage(api, reference, { ctx: dockerCtx, dialect, ...(policy === undefined ? {} : { policy }) }),
    );

    // Then
    expect(requests).toEqual([
      dialect.request(reference),
      {
        method: "GET",
        path: `${dialect === dockerPullDialect ? "" : "/libpod"}/images/${encodeURIComponent(reference)}/json`,
      },
    ]);
  });

  test("fails without pulling when local inspect returns 500", async () => {
    // Given
    const requests: EngineHttpRequest[] = [];
    const api: EngineHttpApi = {
      request: (request) => {
        requests.push(request);
        return Effect.succeed({
          status: 500,
          body: '{"message":"https://user:s3cr3tPass@registry.internal"}',
        });
      },
      stream: (request) => {
        requests.push(request);
        return Stream.empty;
      },
    };

    // When
    const failure = await Effect.runPromise(
      pullImage(api, "alpine:3.20", { ctx: dockerCtx, dialect, policy: "missing" }).pipe(Effect.flip),
    );

    // Then
    expect(failure).toBeInstanceOf(ProviderUnavailableError);
    expect(failure.operation).toBe("pullArtifact");
    expect(JSON.stringify(failure)).not.toContain("s3cr3tPass");
    expect(requests).toHaveLength(1);
    expect(requests[0]?.method).toBe("GET");
  });

  test("fails through missingApi when missing policy has no request transport", async () => {
    // Given
    const api: EngineHttpApi = { stream: () => Stream.empty };

    // When
    const failure = await Effect.runPromise(
      pullImage(api, "alpine:3.20", { ctx: dockerCtx, dialect, policy: "missing" }).pipe(Effect.flip),
    );

    // Then
    expect(failure).toBeInstanceOf(ProviderUnavailableError);
    expect(failure.operation).toBe("pullArtifact");
  });

  test("maps shared status and progressDetail fields to progress", () => {
    // Given
    const line = '{"status":"Downloading","progressDetail":{"current":100,"total":200}}';

    // When
    const frame = parseImagePullFrame(line, dialect);

    // Then
    expect(frame).toEqual({ kind: "progress", stream: "Downloading", current: 100, total: 200 });
  });

  test("trims Podman stream status newlines before publishing", () => {
    const frame = parseImagePullFrame(JSON.stringify({ stream: "Copying blob sha256:abc123\n" }), dialect);
    expect(frame).toEqual({ kind: "progress", stream: "Copying blob sha256:abc123" });
  });

  test("publishes redacted progress events from a streaming response", async () => {
    // Given
    const reference = "registry.internal/team/img:1.0";
    const credentialUrl = "https://user:s3cr3tPass@registry.internal/team/img:1.0";

    // When
    const { events, exit } = await runStreamPull(dialect, reference, [
      bytes(`{"stream":"Trying to pull ${credentialUrl}..."}\n`),
      bytes('{"status":"Downloading","progressDetail":{"current":100,"total":200}}\n'),
    ]);

    // Then
    expect(Exit.isSuccess(exit)).toBe(true);
    expect(events).toHaveLength(2);
    expect(events.every((event) => event._tag === "image-pull-progress")).toBe(true);
    expect(events.every((event) => event.eventName === "image-pull-progress")).toBe(true);
    expect(events[1]?.current).toBe(100);
    expect(events[1]?.total).toBe(200);
    expect(events.every(Schema.is(LandoEventSchema))).toBe(true);
    expect(events.every((event) => DateTime.isDateTime(event.timestamp))).toBe(true);
    const serialized = JSON.stringify(events);
    expect(serialized).not.toContain("s3cr3tPass");
    expect(serialized).toContain("[redacted]");
  });

  test("reassembles split frames and flushes a trailing frame", async () => {
    // Given
    const chunks = [bytes('{"stream":"Trying to '), bytes('pull..."}\n{"stream":"final frame"}')];

    // When
    const { events, exit } = await runStreamPull(dialect, "alpine:3.20", chunks);

    // Then
    expect(Exit.isSuccess(exit)).toBe(true);
    expect(events.map((event) => event.stream)).toEqual(["Trying to pull...", "final frame"]);
  });

  test("uses a buffered request fallback when stream is unavailable", async () => {
    // Given
    const reference = "alpine:3.20";
    const calls: EngineHttpRequest[] = [];
    const responses = [
      { status: 200, body: '{"status":"Downloading","progressDetail":{"current":1,"total":2}}\n' },
      inspectSuccess(reference),
    ];
    const api: EngineHttpApi = {
      request: (request) => {
        calls.push(request);
        return Effect.succeed(responses[calls.length - 1] ?? { status: 500, body: "" });
      },
    };
    const events: ImagePullProgressEvent[] = [];

    // When
    const result = await Effect.runPromise(
      pullImage(api, reference, {
        ctx: dialect === dockerPullDialect ? dockerCtx : landoCtx,
        dialect,
        publish: (event) =>
          Effect.sync(() => {
            events.push(event);
          }),
      }),
    );

    // Then
    expect(result.ref).toBe(reference);
    expect(events).toHaveLength(1);
    expect(calls[0]).toEqual(dialect.request(reference));
  });
});

describe("docker image pull dialect", () => {
  test("builds Docker Engine requests from encoded image and tag values", () => {
    // Given
    const reference = "docker.io/library/alpine:3.20.3";

    // When
    const request = buildImagePullRequest(reference, dockerPullDialect);

    // Then
    expect(request.method).toBe("POST");
    expect(request.path).toContain(`fromImage=${encodeURIComponent("docker.io/library/alpine")}`);
    expect(request.path).toContain(`tag=${encodeURIComponent("3.20.3")}`);
    expect(request.path).not.toContain("/libpod/images/pull");

    const mailpit = buildImagePullRequest("axllent/mailpit:v1.30.1", dockerPullDialect);
    expect(mailpit.path).toContain(`fromImage=${encodeURIComponent("axllent/mailpit")}`);
    expect(mailpit.path).toContain(`tag=${encodeURIComponent("v1.30.1")}`);
    const traefik = buildImagePullRequest("traefik:v3.3", dockerPullDialect);
    expect(traefik.path).toContain("fromImage=traefik");
    expect(traefik.path).toContain("tag=v3.3");
    expect(buildImagePullRequest(reference, dockerPullDialect, { platform: "linux/amd64" }).path).toContain(
      "platform=linux%2Famd64",
    );
    expect(buildImagePullRequest(reference, dockerPullDialect).path).not.toContain("platform=");
  });

  test("splits tags and digests for Docker Engine requests", () => {
    // Given
    const digest = "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

    // When / Then
    expect(parseImageReference("nginx")).toEqual({ fromImage: "nginx", tag: "latest" });
    expect(parseImageReference("localhost:5000/team/app")).toEqual({
      fromImage: "localhost:5000/team/app",
      tag: "latest",
    });
    expect(parseImageReference(`nginx:stable@${digest}`)).toEqual({ fromImage: "nginx", tag: digest });
    expect(buildImagePullRequest(`nginx:stable@${digest}`, dockerPullDialect).path).not.toContain(
      encodeURIComponent("nginx:stable"),
    );
  });

  test("extracts errorDetail messages before the Docker error field", () => {
    // Given / When / Then
    expect(
      parseImagePullFrame('{"errorDetail":{"message":"denied"},"error":"fallback"}', dockerPullDialect),
    ).toEqual({ kind: "error", message: "denied", source: "stream-frame", signature: "denied" });
    expect(parseImagePullFrame('{"error":"manifest unknown"}', dockerPullDialect)).toEqual({
      kind: "error",
      message: "manifest unknown",
      source: "stream-frame",
      signature: "manifest-unknown",
    });
  });

  test("returns the post-pull inspect digest", async () => {
    // Given
    const reference = "alpine:3.20";

    // When
    const { exit, requests } = await runStreamPull(dockerPullDialect, reference, [
      bytes('{"status":"Pull complete"}\n'),
    ]);

    // Then
    expect(exit).toEqual(
      expect.objectContaining({ _tag: "Success", value: { ref: reference, digest: "sha256:test" } }),
    );
    const inspectDialect = dockerPullDialect.inspect;
    if (inspectDialect === undefined) throw new Error("Docker pull dialect must define post-pull inspect");
    expect(requests[1]).toEqual(inspectDialect.request(reference));
  });

  test("fails when post-pull inspect is non-200", async () => {
    // Given
    const api: EngineHttpApi = {
      stream: () => Stream.fromIterable([bytes('{"status":"Pull complete"}\n')]),
      request: () => Effect.succeed({ status: 404, body: '{"message":"No such image"}' }),
    };

    // When
    const failure = await Effect.runPromise(
      pullImage(api, "alpine:3.20", { ctx: dockerCtx, dialect: dockerPullDialect }).pipe(Effect.flip),
    );

    // Then
    expect(failure).toBeInstanceOf(ProviderUnavailableError);
    expect(failure.message).toContain("post-pull inspect HTTP 404");
  });

  test("fails with ProviderInternalError when post-pull inspect JSON is malformed", async () => {
    // Given
    const api: EngineHttpApi = {
      stream: () => Stream.empty,
      request: () => Effect.succeed({ status: 200, body: "not-json" }),
    };

    // When
    const failure = await Effect.runPromise(
      pullImage(api, "alpine:3.20", { ctx: dockerCtx, dialect: dockerPullDialect }).pipe(Effect.flip),
    );

    // Then
    expect(failure).toBeInstanceOf(ProviderInternalError);
    expect(failure.message).toBe("Container engine API returned malformed JSON.");
    expect(failure).toMatchObject({ details: { status: 200, body: "not-json" } });
  });
});

describe("libpod image pull dialect", () => {
  test("uses the libpod path and extracts its error field", () => {
    // Given
    const reference = "docker.io/library/alpine:3.20.3";

    // When / Then
    expect(buildImagePullRequest(reference, libpodPullDialect).path).toBe(
      `/libpod/images/pull?reference=${encodeURIComponent(reference)}&pullProgress=true`,
    );
    expect(buildImagePullRequest(reference, libpodPullDialect, { platform: "linux/amd64" }).path).toBe(
      `/libpod/images/pull?reference=${encodeURIComponent(reference)}&pullProgress=true&OS=linux&Arch=amd64`,
    );
    expect(buildImagePullRequest(reference, libpodPullDialect).path).not.toContain("OS=");
    expect(buildImagePullRequest(reference, libpodPullDialect).path).not.toContain("platform=");
    expect(parseImagePullFrame('{"error":"manifest unknown"}', libpodPullDialect)).toEqual({
      kind: "error",
      message: "manifest unknown",
      source: "stream-frame",
      signature: "manifest-unknown",
    });
  });

  test("retains a closed signature from an HTTP 200 Libpod error frame", async () => {
    // Given: Libpod returns a protocol-level error inside a successful HTTP response.
    const secret = "private-registry.example/team/private-image:latest";

    // When: the real socket client processes the pull protocol response.
    const failure = await withClosingSocket(
      (socketPath) =>
        Effect.runPromise(
          pullImage(makePodmanApiClient(socketPath, landoCtx), secret, {
            ctx: landoCtx,
            dialect: libpodPullDialect,
          }).pipe(Effect.flip),
        ),
      (socket) => {
        socket.once("data", () => {
          const body = `${JSON.stringify({ error: `manifest unknown for ${secret}` })}\n`;
          socket.end(
            `HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`,
          );
        });
      },
    );

    // Then: only closed protocol evidence survives, never the frame text or reference.
    expect(failure).toBeInstanceOf(ProviderUnavailableError);
    expect(failure.details).toMatchObject({
      failureKind: "generic",
      source: "stream-frame",
      signature: "manifest-unknown",
    });
    const serialized = JSON.stringify(failure.details);
    expect(serialized).not.toContain(secret);
    expect(serialized).not.toContain("manifest unknown for");
  });
});

describe.each(dialects)("%s frame parser", (_name, dialect) => {
  test("ignores blank, malformed, and structurally irrelevant frames", () => {
    // Given / When / Then
    expect(parseImagePullFrame("", dialect)).toEqual({ kind: "ignore" });
    expect(parseImagePullFrame("   ", dialect)).toEqual({ kind: "ignore" });
    expect(parseImagePullFrame("not-json", dialect)).toEqual({ kind: "ignore" });
    expect(parseImagePullFrame('{"id":"onlyid"}', dialect)).toEqual({ kind: "ignore" });
  });
});

describe("pull failure handling", () => {
  test.each([
    ["registry docker.io is blocked by policy", "generic", "Content-Length"],
    ["unauthorized: authentication required", "registry-auth", "Content-Length"],
    ["manifest unknown", "generic", "Content-Length"],
    ["registry docker.io is blocked by policy", "generic", "chunked"],
    ["unauthorized: authentication required", "registry-auth", "chunked"],
    ["manifest unknown", "generic", "chunked"],
  ] as const)(
    "preserves HTTP 500 engine reason %s (%s, %s) from the socket wire",
    async (reason, failureKind, framing) => {
      // Given
      const reference = "docker.io/library/alpine:3.20";
      const engineReason = `${reason}: https://user:${unsafeText}@engine.internal`;

      // When
      const failure = await withClosingSocket(
        (socketPath) =>
          Effect.runPromise(
            pullImage(makePodmanApiClient(socketPath, landoCtx), reference, {
              ctx: landoCtx,
              dialect: libpodPullDialect,
            }).pipe(Effect.flip),
          ),
        (socket) =>
          socket.once("data", () => {
            const body = JSON.stringify({ message: engineReason });
            const head =
              framing === "chunked"
                ? `Transfer-Encoding: chunked\r\n\r\n${bytes(body).length.toString(16)}\r\n`
                : `Content-Length: ${bytes(body).length}\r\n\r\n`;
            socket.write(`HTTP/1.1 500 Internal Server Error\r\n${head}${body.slice(0, 10)}`);
            socket.end(`${body.slice(10)}${framing === "chunked" ? "\r\n0\r\n\r\n" : ""}`);
          }),
      );

      // Then
      expect(failure).toBeInstanceOf(ProviderUnavailableError);
      expect(failure.operation).toBe("pullArtifact");
      expect(failure.message).toContain(reason);
      expect(failure.cause).toMatchObject({ kind: "http", details: { status: 500 } });
      expect(failure.details).toMatchObject({
        failureKind,
        details: { status: 500, body: expect.stringContaining(reason) },
      });
      expect(failure.message).toContain("[redacted]");
      expect(JSON.stringify({ message: failure.message, details: failure.details })).not.toContain(
        unsafeText,
      );
      if (failureKind === "registry-auth") expect(failure.remediation).toContain("`podman logout --all`");
      else {
        expect(failure.remediation).not.toContain("lando doctor");
        expect(failure.remediation).not.toContain("lando setup");
      }
    },
  );

  test.each([
    ["TOOMANYREQUESTS: retry later", "toomanyrequests"],
    ["requested access to the resource is denied", "denied"],
    ["MANIFEST_UNKNOWN: manifest missing", "manifest-unknown"],
    ["NAME_UNKNOWN: repository missing", "name-unknown"],
    ["proxyconnect tcp: dial tcp 10.0.0.1:3128: connect: connection refused", "proxy"],
    ['pinging registry: Get "https://registry/v2/": Proxy Authentication Required', "proxy"],
    ["lookup registry.invalid: no such host", "no-such-host"],
    ["dial tcp 127.0.0.1:443: connection refused", "connection-refused"],
    ["request timed out", "timeout"],
    ["tls: failed to verify certificate", "tls"],
    ["opaque private failure", "unknown"],
    ["notdeniedx tlsish timeouts", "unknown"],
  ] as const)("retains closed stream signature %s", (message, signature) => {
    // Given/When: an untrusted Libpod error frame crosses the parser boundary.
    const frame = parseImagePullFrame(JSON.stringify({ error: message }), libpodPullDialect);

    // Then: its origin and signature are from closed sets.
    expect(frame).toEqual({ kind: "error", message, source: "stream-frame", signature });
  });

  const cases: ReadonlyArray<{ readonly message: string; readonly expected: PullFailureKind }> = [
    { message: "UNAUTHORIZED: access denied", expected: "registry-auth" },
    { message: "authentication required", expected: "registry-auth" },
    { message: "registry request failed with status 401", expected: "registry-auth" },
    { message: "unable to retrieve auth token", expected: "registry-auth" },
    { message: "invalid username/password", expected: "registry-auth" },
    {
      message: 'parsing reference "busybox:$BB_TAG": invalid reference format',
      expected: "invalid-reference",
    },
    { message: "repository name must be lowercase", expected: "invalid-reference" },
    { message: "invalid image reference", expected: "invalid-reference" },
    { message: "Proxy Authentication Required", expected: "generic" },
    { message: "manifest unknown", expected: "generic" },
    { message: "no such host", expected: "generic" },
    { message: "connection refused", expected: "generic" },
    { message: "", expected: "generic" },
  ];

  for (const { message, expected } of cases) {
    test(`classifies ${JSON.stringify(message)} as ${expected}`, () => {
      expect(classifyPullFailure(message)).toBe(expected);
    });
  }

  test.each([
    ["tls: failed to verify certificate: x509: certificate signed by unknown authority", true],
    ["proxyconnect tcp: dial tcp: lookup proxy.corp: no such host", true],
    ["Proxy Authentication Required", true],
    ["dial tcp 10.0.0.1:443: i/o timeout", true],
    ["manifest unknown", false],
    ["unauthorized: authentication required", false],
  ])("a pull that fails with %s gets the engine's own network advice: %p", async (error, expected) => {
    const pullNetworkRemediation = "Change this engine's network settings.";
    const pull = (ctx: ProviderErrorContext) =>
      Effect.runPromise(
        pullImage(
          { stream: () => Stream.fromIterable([bytes(`${JSON.stringify({ error })}\n`)]) },
          "registry.internal/team/img:1.0",
          { ctx, dialect: libpodPullDialect },
        ).pipe(Effect.flip),
      );
    const advised = await pull({ ...landoCtx, pullNetworkRemediation });
    expect(advised.remediation === pullNetworkRemediation).toBe(expected);
    if (!expected) expect(advised.remediation).toBe((await pull(landoCtx)).remediation);
  });

  test("uses registry-auth remediation and redacts an in-stream failure", async () => {
    // Given
    const reference = "registry.internal/team/img:1.0";
    const credentialUrl = "https://user:s3cr3tPass@registry.internal/team/img:1.0";

    // When
    const failure = await Effect.runPromise(
      pullImage(
        { stream: () => Stream.fromIterable([bytes(`{"error":"unauthorized for ${credentialUrl}"}\n`)]) },
        reference,
        { ctx: landoCtx, dialect: libpodPullDialect },
      ).pipe(Effect.flip),
    );

    // Then
    expect(failure).toBeInstanceOf(ProviderUnavailableError);
    expect(failure.remediation).toContain("`podman logout --all`");
    expect(failure.remediation).toContain("`docker logout`");
    expect(failure.remediation).toContain("${XDG_RUNTIME_DIR}/containers/auth.json");
    expect(failure.remediation).toContain("$REGISTRY_AUTH_FILE");
    expect(failure.remediation).toContain("$DOCKER_CONFIG");
    expect(failure.remediation).toContain("~/.docker/config.json");
    expect(failure.remediation).toContain("auths");
    expect(failure.details).toMatchObject({ failureKind: "registry-auth" });
    expect(JSON.stringify(failure)).not.toContain("s3cr3tPass");
  });

  test("re-tags non-2xx stream failures as pull failures with registry-auth remediation", async () => {
    // Given: the stream transport rejected before the pull loop saw any frame.
    const transportError = new ProviderUnavailableError({
      providerId: "docker",
      operation: "docker-api",
      message: "Container runtime stream request failed with HTTP 401.",
      details: {
        method: "POST",
        path: "/images/create?fromImage=registry.internal%2Fteam%2Fimg&tag=1.0",
        status: 401,
      },
      remediation: "Install or start the `docker` provider and confirm it can perform `docker-api`.",
    });

    // When
    const failure = await Effect.runPromise(
      pullImage({ stream: () => Stream.fail(transportError) }, "registry.internal/team/img:1.0", {
        ctx: { providerId: "docker", remediation: "docker remediation", env: {} },
        dialect: dockerPullDialect,
      }).pipe(Effect.flip),
    );

    // Then
    expect(failure).toBeInstanceOf(ProviderUnavailableError);
    expect(failure.providerId).toBe("docker");
    expect(failure.operation).toBe("pullArtifact");
    expect(failure.message).toBe("Container image pull failed: HTTP 401.");
    expect(failure.details).toMatchObject({ failureKind: "registry-auth" });
    expect(failure.remediation).toContain("`docker logout`");
  });

  test("classifies a stream connection failure without changing its provider error class", async () => {
    // Given a typed transport cause from an image pull.
    const cause = new ContainerTransportError({
      kind: "connect",
      operation: "podman-api",
      message: "connection failed",
    });
    const transportError = new ProviderUnavailableError({
      providerId: "lando",
      operation: "podman-api",
      message: "Container runtime stream request failed with HTTP 500.",
      cause,
      remediation: "Install or start the `lando` provider and confirm it can perform `podman-api`.",
    });

    // When
    const failure = await Effect.runPromise(
      pullImage({ stream: () => Stream.fail(transportError) }, "alpine:3.20", {
        ctx: landoCtx,
        dialect: libpodPullDialect,
      }).pipe(Effect.flip),
    );

    // Then the pull classification is closed and the typed cause remains reachable.
    expect(failure).toBeInstanceOf(ProviderUnavailableError);
    expect(failure.operation).toBe("pullArtifact");
    expect(failure.details).toMatchObject({ failureKind: "generic" });
    expect(failure.cause).toBe(transportError);
  });

  test("redacts credentials from socket transport failures", async () => {
    // Given
    const ctx = { ...landoCtx, env: { REGISTRY_TOKEN: unsafeText } };
    const reference = `registry.internal/team/img:${unsafeText}`;

    // When
    const failure = await withClosingSocket((socketPath) =>
      Effect.runPromise(
        pullImage(makePodmanApiClient(socketPath, ctx), reference, {
          ctx,
          dialect: libpodPullDialect,
        }).pipe(Effect.flip),
      ),
    );

    // Then
    expect(failure).toBeInstanceOf(ProviderUnavailableError);
    const serialized = JSON.stringify({ message: failure.message, details: failure.details });
    const inspected = inspect({ message: failure.message, details: failure.details });
    for (const text of [serialized, inspected]) {
      expect(text).not.toContain(unsafeText);
      expect(text).not.toContain(encodedUnsafeText);
    }
  });

  test("reports the supplied podman provider context", async () => {
    // Given
    const podmanCtx = { providerId: "podman", remediation: "Repair Podman and retry.", env: {} } as const;

    // When
    const failure = await Effect.runPromise(
      pullImage(
        { request: () => Effect.succeed({ status: 500, body: '{"message":"failed"}' }) },
        "alpine:3.20",
        { ctx: podmanCtx, dialect: libpodPullDialect },
      ).pipe(Effect.flip),
    );

    // Then
    expect(failure).toBeInstanceOf(ProviderUnavailableError);
    expect(failure.providerId).toBe("podman");
    expect(failure.remediation).toBe(podmanCtx.remediation);
  });

  test("fails through missingApi when neither transport method exists", async () => {
    // Given / When
    const failure = await Effect.runPromise(
      pullImage({}, "alpine:3.20", { ctx: dockerCtx, dialect: dockerPullDialect }).pipe(Effect.flip),
    );

    // Then
    expect(failure).toBeInstanceOf(ProviderUnavailableError);
    expect(failure.providerId).toBe("docker");
  });

  test("emits no output through console or process streams", async () => {
    // Given
    const spies = [
      spyOn(console, "log").mockImplementation(() => undefined),
      spyOn(console, "error").mockImplementation(() => undefined),
      spyOn(console, "warn").mockImplementation(() => undefined),
      spyOn(console, "info").mockImplementation(() => undefined),
      spyOn(process.stdout, "write").mockImplementation(() => true),
      spyOn(process.stderr, "write").mockImplementation(() => true),
    ];

    try {
      // When
      await Effect.runPromise(
        pullImage(
          {
            stream: () => Stream.fromIterable([bytes('{"stream":"pulling"}\n')]),
            request: () => Effect.succeed(inspectSuccess("alpine:3.20")),
          },
          "alpine:3.20",
          {
            ctx: landoCtx,
            dialect: libpodPullDialect,
          },
        ),
      );

      // Then
      expect(spies.every((spy) => spy.mock.calls.length === 0)).toBe(true);
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
  });

  test("rejects syntactically malformed image references before calling the engine API (#3665)", async () => {
    const podmanCtx = {
      providerId: "podman",
      remediation: "Run `lando doctor --provider=podman` to inspect the Podman socket, then retry.",
      env: {},
    } as const;
    let calls = 0;
    const api: EngineHttpApi = {
      request: () => {
        calls += 1;
        return Effect.succeed({ status: 200, body: "{}" });
      },
      stream: () => {
        calls += 1;
        return Stream.empty;
      },
    };
    for (const bad of ["busybox:$BB_TAG", "Node:22", "node:latest:x", "localhost:4010/Node:22"]) {
      const failure = await Effect.runPromise(
        pullImage(api, bad, { ctx: podmanCtx, dialect: libpodPullDialect }).pipe(Effect.flip),
      );
      expect(failure).toBeInstanceOf(ProviderConfigError);
      expect(failure.remediation).not.toContain("lando doctor");
      expect(failure.remediation).toContain("image reference");
      expect(failure.details).toMatchObject({ reference: bad, failureKind: "invalid-reference" });
    }
    const credentialFailure = await Effect.runPromise(
      pullImage(api, `https://user:${unsafeText}@registry.internal/team/img:1.0`, {
        ctx: podmanCtx,
        dialect: libpodPullDialect,
      }).pipe(Effect.flip),
    );
    expect(credentialFailure).toBeInstanceOf(ProviderConfigError);
    expect(JSON.stringify(credentialFailure)).not.toContain(unsafeText);
    expect(calls).toBe(0);
  });

  test("classifies daemon reference-parse and HTTP status failures accurately (#3665)", async () => {
    const podmanCtx = {
      providerId: "podman",
      remediation: "Run `lando doctor --provider=podman` to inspect the Podman socket, then retry.",
      env: {},
    } as const;
    const transportError = new ProviderUnavailableError({
      providerId: "podman",
      operation: "podman-api",
      message: "Container runtime stream request failed with HTTP 500.",
      details: {
        status: 500,
        body: JSON.stringify({
          cause: "invalid reference format",
          message: 'parsing reference "busybox:1.36": invalid reference format',
        }),
      },
      remediation: podmanCtx.remediation,
    });

    const streamFailure = await Effect.runPromise(
      pullImage({ stream: () => Stream.fail(transportError) }, "busybox:1.36", {
        ctx: podmanCtx,
        dialect: libpodPullDialect,
      }).pipe(Effect.flip),
    );
    expect(streamFailure).toBeInstanceOf(ProviderConfigError);
    expect(streamFailure.remediation).not.toContain("lando doctor");
    expect(streamFailure.remediation).toContain("image reference");
    expect(streamFailure.details).toMatchObject({ failureKind: "invalid-reference" });

    const http400RefFailure = await Effect.runPromise(
      pullImage(
        {
          request: () =>
            Effect.succeed({
              status: 400,
              body: '{"message":"invalid reference format"}',
            }),
        },
        "busybox:1.36",
        { ctx: podmanCtx, dialect: libpodPullDialect },
      ).pipe(Effect.flip),
    );
    expect(http400RefFailure).toBeInstanceOf(ProviderConfigError);
    expect(http400RefFailure.details).toMatchObject({ failureKind: "invalid-reference" });

    // An unrelated HTTP 400 (for example a bad platform parameter) stays generic and keeps provider remediation.
    const http400OtherFailure = await Effect.runPromise(
      pullImage(
        {
          request: () =>
            Effect.succeed({
              status: 400,
              body: '{"message":"unsupported platform linux/bogus for localhost:4010/app"}',
            }),
        },
        "localhost:4010/app:1.36",
        { ctx: podmanCtx, dialect: libpodPullDialect },
      ).pipe(Effect.flip),
    );
    expect(http400OtherFailure).toBeInstanceOf(ProviderUnavailableError);
    expect(http400OtherFailure.remediation).toBe(podmanCtx.remediation);
    expect(http400OtherFailure.details).toMatchObject({ failureKind: "generic" });

    const frameFailure = await Effect.runPromise(
      pullImage(
        {
          stream: () =>
            Stream.fromIterable([
              bytes('{"error":"parsing reference \\"busybox:1.36\\": invalid reference format"}\n'),
            ]),
        },
        "busybox:1.36",
        { ctx: podmanCtx, dialect: libpodPullDialect },
      ).pipe(Effect.flip),
    );
    expect(frameFailure).toBeInstanceOf(ProviderConfigError);
    expect(frameFailure.remediation).not.toContain("lando doctor");
    expect(frameFailure.details).toMatchObject({
      failureKind: "invalid-reference",
      signature: "invalid-reference",
    });

    // An echoed malformed reference containing "401" stays invalid-reference; HTTP 401/403 classify as registry-auth;
    // unrelated HTTP 400 errors (including ones naming a :4010 host) stay generic instead of blaming reference syntax.
    expect(classifyPullFailure('parsing reference "localhost:4010/Node:22": invalid reference format')).toBe(
      "invalid-reference",
    );
    expect(classifyPullFailure('parsing reference "busybox:$TAG_401": invalid reference format')).toBe(
      "invalid-reference",
    );
    expect(classifyPullFailure("invalid reference format", 400)).toBe("invalid-reference");
    expect(classifyPullFailure("denied by registry", 401)).toBe("registry-auth");
    expect(classifyPullFailure("forbidden", 403)).toBe("registry-auth");
    expect(classifyPullFailure("unsupported platform", 400)).toBe("generic");
    expect(classifyPullFailure("bad parameter for localhost:4010/app", 400)).toBe("generic");

    const port401Failure = await Effect.runPromise(
      pullImage(
        {
          request: () =>
            Effect.succeed({
              status: 500,
              body: '{"message":"parsing reference \\"localhost:4010/Node:22\\": invalid reference format"}',
            }),
        },
        "localhost:4010/node:22",
        { ctx: podmanCtx, dialect: libpodPullDialect },
      ).pipe(Effect.flip),
    );
    expect(port401Failure).toBeInstanceOf(ProviderConfigError);
    expect(port401Failure.details).toMatchObject({ failureKind: "invalid-reference" });
  });
});
