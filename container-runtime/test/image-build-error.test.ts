import { expect, test } from "bun:test";
import { encodeCommandResult } from "@lando/sdk/command-result";
import { ProviderUnavailableError } from "@lando/sdk/errors";
import { createRedactor } from "@lando/sdk/secrets";
import { Effect, Schema } from "effect";
import { requestContainerBuild } from "../src/image-build-http.ts";

test.each(["error", "errorDetail"] as const)(
  "redacts explicit secret values in daemon %s frames",
  async (field) => {
    // Given
    const canary = "opaque-build-canary-1261";
    const message = `engine said ${canary}; exit status 1`;
    const frame = field === "error" ? { error: message } : { errorDetail: { message } };
    const request = () => Effect.succeed({ status: 200, body: JSON.stringify(frame) });
    // When
    const failure = await Effect.runPromise(
      Effect.flip(
        requestContainerBuild({
          request,
          options: { providerId: "docker", api: { request }, sourceEnv: {} },
          path: "/build",
          tag: "lando-web",
          stdin: (async function* () {})(),
          secretValues: [canary],
        }),
      ),
    );
    // Then
    expect(failure._tag).toBe("ArtifactBuildError");
    expect(failure.message).toContain("engine said [redacted]; exit status 1");
    expect(JSON.stringify(failure)).not.toContain(canary);
  },
);

test.each([
  ["a build argument that prefixes it", "shared-private-suffix", ["shared"]],
  ["a secret pattern inside it", "opaque password=inner private-suffix", []],
] as const)("masks a registered value whole despite %s", async (_case, canary, buildArgs) => {
  // Given
  const request = () =>
    Effect.succeed({ status: 200, body: JSON.stringify({ error: `engine said ${canary}; exit status 1` }) });
  // When
  const failure = await Effect.runPromise(
    Effect.flip(
      requestContainerBuild({
        request,
        options: { providerId: "docker", api: { request }, sourceEnv: {} },
        path: "/build",
        tag: "lando-web",
        stdin: (async function* () {})(),
        secretValues: [...buildArgs, canary],
      }),
    ),
  );
  // Then
  expect(failure.message).toContain("engine said [redacted]; exit status 1");
  expect(JSON.stringify(failure)).not.toContain("private-suffix");
});

test.each(["error", "errorDetail"] as const)("projects a redacted daemon %s frame", async (field) => {
  // Given
  const daemonMessage = 'building at STEP "RUN mkdir -p /etc/lando": password=hunter2 exit status 1';
  const frame = field === "error" ? { error: daemonMessage } : { errorDetail: { message: daemonMessage } };
  const request = () => Effect.succeed({ status: 200, body: JSON.stringify(frame) });

  // When
  const failure = await Effect.runPromise(
    Effect.flip(
      requestContainerBuild({
        request,
        options: { providerId: "docker", api: { request }, sourceEnv: {} },
        path: "/build",
        tag: "lando-web",
        stdin: (async function* () {})(),
        secretValues: [],
      }),
    ),
  );
  const output = await Effect.runPromise(
    encodeCommandResult({
      command: "app:start",
      resultSchema: Schema.Void,
      outcome: { _tag: "failure", error: failure, additionalErrors: [] },
      redactor: createRedactor("secrets"),
    }),
  );

  // Then
  expect(output).toContain("mkdir -p /etc/lando");
  expect(output).toContain("exit status 1");
  expect(output).toContain("ArtifactBuildError");
  expect(output).toContain("[redacted]");
  expect(output).not.toContain("hunter2");
  expect(failure.message).not.toContain("hunter2");
  expect(failure.remediation).toBe("Check the failing build step, correct it, and rebuild.");
});

test.each(["error", "errorDetail"] as const)(
  "preserves the redacted cause of a long daemon %s frame",
  async (field) => {
    const secret = "sensitive-build-argument";
    const reason = "committing container: storage device is full";
    // The registered value straddles the retained prefix boundary before redaction.
    const step = "RUN write server.xml ".padEnd(1010, "x");
    const diagnostic = `${step}${secret}: ${"x".repeat(6200)}: password=hunter2 ${reason}`;
    const frame = field === "error" ? { error: diagnostic } : { errorDetail: { message: diagnostic } };
    const request = () =>
      Effect.succeed({
        status: 200,
        body: JSON.stringify(frame),
      });

    // When
    const failure = await Effect.runPromise(
      Effect.flip(
        requestContainerBuild({
          request,
          options: { providerId: "podman", api: { request }, sourceEnv: {} },
          path: "/build",
          tag: "lando-web",
          stdin: (async function* () {})(),
          secretValues: [secret],
        }),
      ),
    );

    // Then
    expect(failure).toMatchObject({
      _tag: "ArtifactBuildError",
      details: { tag: "lando-web", message: expect.stringContaining(reason) },
    });
    expect(failure.message).toContain("RUN write server.xml");
    expect(failure.message).toContain("[redacted]");
    expect(failure.message).toContain("…");
    expect(failure.message).toEndWith(reason);
    expect(failure.message.length).toBeLessThanOrEqual(4096 + "Container image build failed: ".length);
    expect(JSON.stringify(failure)).not.toContain(secret.slice(0, 14));
    expect(JSON.stringify(failure)).not.toContain("hunter2");
  },
);

test.each([
  ["shared", "shared-private-suffix"],
  ["shared", "shared/private-suffix"],
  ["%", "shared/private-suffix"],
])("masks complete overlapping build arguments beginning with %s", async (short, secret) => {
  // Given
  const request = () =>
    Effect.succeed({
      status: 200,
      body: JSON.stringify({ error: `RUN echo ${secret} ${encodeURIComponent(secret)}: exit status 1` }),
    });

  // When
  const failure = await Effect.runPromise(
    Effect.flip(
      requestContainerBuild({
        request,
        options: { providerId: "docker", api: { request }, sourceEnv: {} },
        path: "/build",
        tag: "lando-web",
        stdin: (async function* () {})(),
        secretValues: [short, secret],
      }),
    ),
  );

  // Then
  expect(failure.message).toContain("exit status 1");
  expect(failure.message).toContain("[redacted]");
  expect(JSON.stringify(failure)).not.toContain("private-suffix");
});

test("preserves unavailable classification when the build socket is down", async () => {
  // Given
  const request = () =>
    Effect.fail(
      new ProviderUnavailableError({
        providerId: "podman",
        operation: "buildArtifact",
        message: "Connection refused",
        remediation: "Install or start the `podman` provider and confirm it can perform `buildArtifact`.",
      }),
    );

  // When
  const failure = await Effect.runPromise(
    Effect.flip(
      requestContainerBuild({
        request,
        options: { providerId: "podman", api: { request }, sourceEnv: {} },
        path: "/build",
        tag: "lando-web",
        stdin: (async function* () {})(),
        secretValues: [],
      }),
    ),
  );

  // Then
  expect(failure._tag).toBe("ProviderUnavailableError");
  expect(failure.message).toBe("Connection refused");
});
