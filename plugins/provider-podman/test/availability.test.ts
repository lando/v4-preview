import { describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { layer as makeProviderLayer } from "@lando/provider-podman";
import { ProviderUnavailableError } from "@lando/sdk/errors";
import { RuntimeProvider } from "@lando/sdk/services";
import { Effect } from "effect";
import { withPing } from "./podman-api-fixtures.ts";

describe("provider-podman isAvailable", () => {
  test("getStatus fails with the ping failure instead of claiming the provider is running", async () => {
    const failure = new ProviderUnavailableError({
      providerId: "podman",
      operation: "ping",
      message: "Podman stopped answering.",
      remediation: "Start the Podman API service.",
    });
    const provider = await Effect.runPromise(
      RuntimeProvider.pipe(
        Effect.provide(
          makeProviderLayer({
            platform: "linux",
            podmanApi: {
              info: Effect.succeed({ version: { Version: "6.0.2" } }),
              ping: Effect.fail(failure),
            },
          }),
        ),
      ),
    );
    const status = await Effect.runPromise(Effect.result(provider.getStatus));
    expect(status).toMatchObject({
      _tag: "Failure",
      failure: {
        _tag: "ProviderUnavailableError",
        operation: "getStatus",
        message: failure.message,
        remediation:
          "Start the Podman API service, verify access to the configured Podman socket, then retry the command.",
        cause: failure,
      },
    });
  });

  test("repeated pings keep the provider selection snapshot without declaring emulation", async () => {
    const host = { arch: "arm64", os: "linux", emulatedArchitectures: ["linux/amd64"] };
    const calls: string[] = [];
    const podmanApi = {
      ping: Effect.sync(() => {
        calls.push("ping");
      }),
      info: Effect.sync(() => {
        calls.push("info");
        return { version: { Version: "6.0.2" }, host };
      }),
    };
    const provider = await Effect.runPromise(
      RuntimeProvider.pipe(Effect.provide(makeProviderLayer({ platform: "darwin", podmanApi }))),
    );
    const snapshot = { state: "running", message: "ready", amd64Registration: "provider-selection" } as const;
    expect(await Effect.runPromise(provider.getStatus)).toEqual(snapshot);
    host.emulatedArchitectures = [];
    expect(await Effect.runPromise(provider.getStatus)).toEqual(snapshot);
    expect(calls).toEqual(["info", "ping", "ping"]);
    expect(provider.capabilities.architectureEmulation).toBe(false);
  });

  test("reports available when the Podman API responds to /info", async () => {
    const provider = await Effect.runPromise(
      RuntimeProvider.pipe(
        Effect.provide(
          makeProviderLayer({
            platform: "linux",
            podmanApi: withPing({ info: Effect.succeed({ version: { Version: "6.0.2" } }) }),
          }),
        ),
      ),
    );
    expect(await Effect.runPromise(provider.isAvailable)).toBe(true);
  });

  test("reports unavailable when the Podman API info probe fails", async () => {
    let infoCalls = 0;
    const provider = await Effect.runPromise(
      RuntimeProvider.pipe(
        Effect.provide(
          makeProviderLayer({
            platform: "linux",
            podmanApi: withPing({
              info: Effect.sync(() => {
                infoCalls += 1;
                return infoCalls;
              }).pipe(
                Effect.flatMap((call) =>
                  call === 1
                    ? Effect.succeed({ version: { Version: "6.0.2" } })
                    : Effect.fail(
                        new ProviderUnavailableError({
                          providerId: "podman",
                          operation: "podman-info",
                          message: "Podman is not reachable.",
                          remediation: "Start Podman and retry.",
                        }),
                      ),
                ),
              ),
            }),
          }),
        ),
      ),
    );
    expect(await Effect.runPromise(provider.isAvailable)).toBe(false);
  });

  test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "a socket this user may not open says how to use one they can",
    async () => {
      const root = await mkdtemp(join(tmpdir(), "lando-podman-denied-"));
      const socketPath = join(root, "podman.sock");
      try {
        await writeFile(socketPath, "", { mode: 0o000 });
        const error = await Effect.runPromise(
          RuntimeProvider.pipe(
            Effect.provide(makeProviderLayer({ platform: "linux", env: {}, socketPath })),
            Effect.flip,
          ),
        );
        expect(error.remediation).toStartWith("Your user can't open the Podman socket.");
        expect(error.remediation).not.toContain("systemctl");
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    },
  );

  test("fails with the engine's own message when a connected Podman stops answering", async () => {
    const silent = new ProviderUnavailableError({
      providerId: "podman",
      operation: "engine-liveness",
      message: "Podman stopped answering: no reply for 60 seconds while checking the engine.",
      remediation: "Restart Podman.",
    });
    let infoCalls = 0;
    const info = Effect.suspend(() =>
      infoCalls++ === 0 ? Effect.succeed({ version: { Version: "6.0.2" } }) : Effect.fail(silent),
    );
    const provider = await Effect.runPromise(
      RuntimeProvider.pipe(
        Effect.provide(makeProviderLayer({ platform: "linux", podmanApi: withPing({ info }) })),
      ),
    );
    expect(await Effect.runPromise(provider.isAvailable.pipe(Effect.flip))).toEqual(silent);

    const connecting = await Effect.runPromise(
      RuntimeProvider.pipe(
        Effect.provide(
          makeProviderLayer({ platform: "linux", podmanApi: withPing({ info: Effect.fail(silent) }) }),
        ),
        Effect.flip,
      ),
    );
    expect(connecting).toEqual(silent);
  });
});
