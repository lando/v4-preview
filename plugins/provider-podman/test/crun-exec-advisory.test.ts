import { describe, expect, test } from "bun:test";
import { layer as makeProviderLayer } from "@lando/provider-podman";
import { ServiceExecError } from "@lando/sdk/errors";
import { AbsolutePath, AppId, type AppPlan, ProviderId, ServiceName } from "@lando/sdk/schema";
import { RuntimeProvider } from "@lando/sdk/services";
import { DateTime, Effect, Stream } from "effect";

import { withPing } from "./podman-api-fixtures.ts";

const libpodInfo = (podman: string) => ({
  version: { Version: podman },
  host: {
    arch: "amd64",
    security: { rootless: true },
    ociRuntime: {
      name: "crun",
      version: "crun version 1.31\ncommit: a84965e1278d08d6c75d5b8a41a3e72a7a11fa5b\n",
    },
  },
});

const app = AppId.make("crun-advisory");
const service = ServiceName.make("app");
const provider = ProviderId.make("podman");
const metadata = {
  resolvedAt: DateTime.makeUnsafe("2026-11-28T00:00:00Z"),
  source: "provider-podman/crun-exec-advisory.test.ts",
  runtime: 4 as const,
};
const plan: AppPlan = {
  id: app,
  name: "crun-advisory",
  slug: "crun-advisory",
  root: AbsolutePath.make("/tmp/crun-advisory"),
  provider,
  services: {
    [service]: {
      name: service,
      type: "compose",
      provider,
      artifact: { kind: "ref", ref: "alpine:3.20" },
      environment: {},
      mounts: [],
      endpoints: [],
      routes: [],
      dependsOn: [],
      hostAliases: [],
      metadata,
      extensions: {},
    },
  },
  routes: [],
  stores: [],
  fileSync: [],
  metadata,
  extensions: {},
};

// What rootless Podman 6.0.1 with crun 1.31 writes when the user manager raised its oom_score_adj floor.
const denialFrame = (() => {
  const payload = new TextEncoder().encode(
    "Error: crun: write to `/proc/self/oom_score_adj`: Permission denied: OCI permission denied\n",
  );
  const frame = new Uint8Array(8 + payload.length);
  frame[0] = 2;
  new DataView(frame.buffer).setUint32(4, payload.length);
  frame.set(payload, 8);
  return frame;
})();

const providerFor = (info: unknown) =>
  RuntimeProvider.pipe(
    Effect.provide(
      makeProviderLayer({
        platform: "linux",
        podmanApi: withPing({
          info: Effect.succeed(info),
          request: (request) =>
            Effect.succeed(
              request.method === "POST" && request.path.endsWith("/exec")
                ? { status: 201, body: JSON.stringify({ Id: "exec-1" }) }
                : { status: 200, body: JSON.stringify({ Running: false, ExitCode: 126 }) },
            ),
          stream: (request) =>
            Stream.suspend(() => {
              request.onResponseHead?.();
              return Stream.make(denialFrame);
            }),
        }),
      }),
    ),
  );

const execDenial = (info: unknown) =>
  Effect.runPromise(
    providerFor(info).pipe(
      Effect.flatMap((runtime) =>
        Effect.result(runtime.exec({ app, service, plan }, { command: ["true"], raw: true })),
      ),
    ),
  );

describe("provider-podman crun exec advisory", () => {
  test("advises rootless Podman that cannot exec with its crun and maps the denial to the fix", async () => {
    const advisories = await Effect.runPromise(
      providerFor(libpodInfo("6.1.3")).pipe(Effect.map((p) => p.advisories)),
    );
    expect(advisories).toMatchObject([
      {
        code: "LANDO_CRUN_EXEC_DENIED",
        remediation: expect.stringContaining("lando setup --provider=lando"),
        context: { podmanVersion: "6.1.3", crunVersion: "1.31" },
      },
    ]);

    const result = await execDenial(libpodInfo("6.1.3"));
    expect(result._tag).toBe("Failure");
    if (result._tag !== "Failure") return;
    expect(result.failure).toBeInstanceOf(ServiceExecError);
    expect(result.failure).toMatchObject({ details: { code: "LANDO_CRUN_EXEC_DENIED" } });
  });

  test("has no advisory once Podman includes the exec fix and leaves exec results alone", async () => {
    const advisories = await Effect.runPromise(
      providerFor(libpodInfo("6.2.1")).pipe(Effect.map((p) => p.advisories)),
    );
    expect(advisories).toBeUndefined();

    const result = await execDenial(libpodInfo("6.2.1"));
    expect(result).toMatchObject({ _tag: "Success", success: { exitCode: 126 } });
  });
});
