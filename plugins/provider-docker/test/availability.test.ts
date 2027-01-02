import { describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  dockerApiVersionUnavailable,
  negotiateDockerApiVersion,
} from "@lando/container-runtime/docker/api-version";
import { layer as makeProviderLayer } from "@lando/provider-docker";
import { ProviderUnavailableError } from "@lando/sdk/errors";
import { RuntimeProvider } from "@lando/sdk/services";
import { Effect } from "effect";

describe("provider-docker isAvailable", () => {
  test("reports available when the Docker daemon responds to /info", async () => {
    const provider = await Effect.runPromise(
      RuntimeProvider.pipe(
        Effect.provide(
          makeProviderLayer({
            platform: "linux",
            env: {},
            dockerApi: { info: Effect.succeed({ ID: "fixture-docker" }) },
          }),
        ),
      ),
    );
    expect(await Effect.runPromise(provider.isAvailable)).toBe(true);
  });

  test("reports unavailable when the Docker daemon socket is unreachable", async () => {
    const provider = await Effect.runPromise(
      RuntimeProvider.pipe(
        Effect.provide(
          makeProviderLayer({
            platform: "linux",
            env: {},
            dockerHost: "/nonexistent/lando-docker-test.sock",
          }),
        ),
      ),
    );
    expect(await Effect.runPromise(provider.isAvailable)).toBe(false);
  });

  test("fails with both version ranges when the daemon API is incompatible", async () => {
    const negotiation = negotiateDockerApiVersion({ minApiVersion: "1.50", apiVersion: "1.55" });
    if (negotiation.ok) throw new Error("expected incompatible daemon range");
    const versionError = dockerApiVersionUnavailable(
      { providerId: "docker", remediation: "Start Docker.", env: {} },
      negotiation,
    );
    let infoCalls = 0;
    const provider = await Effect.runPromise(
      RuntimeProvider.pipe(
        Effect.provide(
          makeProviderLayer({
            platform: "linux",
            env: {},
            dockerApi: {
              info: Effect.suspend(() => {
                infoCalls += 1;
                return infoCalls === 1 ? Effect.succeed({ ID: "fixture-docker" }) : Effect.fail(versionError);
              }),
            },
          }),
        ),
      ),
    );
    const availability = await Effect.runPromise(provider.isAvailable.pipe(Effect.flip));
    expect(availability.message).toContain("1.43-1.44");
    expect(availability.message).toContain("1.50-1.55");
    const status = await Effect.runPromise(provider.getStatus.pipe(Effect.flip));
    expect(status._tag).toBe("ProviderUnavailableError");
    expect(status.message).toContain("1.43-1.44");
    expect(status.message).toContain("1.50-1.55");
    expect(status.remediation).toContain("DOCKER_API_VERSION");
  });

  test("fails with the engine's own message when a connected Docker stops answering", async () => {
    const silent = new ProviderUnavailableError({
      providerId: "docker",
      operation: "engine-liveness",
      message: "Docker stopped answering: no reply for 60 seconds while checking the engine.",
      remediation: "Restart Docker.",
    });
    let infoCalls = 0;
    const info = Effect.suspend(() =>
      infoCalls++ === 0 ? Effect.succeed({ ID: "fixture-docker" }) : Effect.fail(silent),
    );
    const provider = await Effect.runPromise(
      RuntimeProvider.pipe(
        Effect.provide(makeProviderLayer({ platform: "linux", env: {}, dockerApi: { info } })),
      ),
    );
    expect(await Effect.runPromise(provider.isAvailable.pipe(Effect.flip))).toEqual(silent);
  });

  test("an operation that cannot connect names the runtime to start", async () => {
    // Given a Colima socket that does not exist, reached through the real transport
    const dockerHost = `/tmp/lando-${process.pid}-absent/.colima/default/docker.sock`;
    const provider = await Effect.runPromise(
      RuntimeProvider.pipe(Effect.provide(makeProviderLayer({ platform: "darwin", env: {}, dockerHost }))),
    );

    // When
    const inspect = provider.inspectResourceNames?.({ kind: "volume", limit: 1 });
    if (inspect === undefined) throw new Error("docker provider has no resource inspector");
    const failures = await Promise.all([
      Effect.runPromise(Effect.flip(provider.getStatus)),
      Effect.runPromise(Effect.flip(inspect)),
    ]);

    // Then
    for (const error of failures) {
      expect(error._tag).toBe("ProviderUnavailableError");
      expect(error.remediation).toStartWith("Start Colima (`colima start`)");
    }
  });

  test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "an operation refused by the socket's permissions says how to get access",
    async () => {
      // Given a socket path this user may not open
      const root = await mkdtemp(join(tmpdir(), "lando-docker-denied-"));
      const dockerHost = join(root, "docker.sock");
      try {
        await writeFile(dockerHost, "", { mode: 0o000 });
        const provider = await Effect.runPromise(
          RuntimeProvider.pipe(Effect.provide(makeProviderLayer({ platform: "linux", env: {}, dockerHost }))),
        );

        // When
        const error = await Effect.runPromise(Effect.flip(provider.getStatus));

        // Then
        expect(error.message).toContain("Permission denied");
        expect(error.remediation).toContain("`docker` group");
        expect(error.remediation).not.toContain("Start Docker");
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    },
  );
});
