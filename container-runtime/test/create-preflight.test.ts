import { expect, test } from "bun:test";
import {
  AbsolutePath,
  AppId,
  type AppPlan,
  PortablePath,
  ProviderId,
  ServiceName,
  type ServicePlan,
} from "@lando/sdk/schema";
import { DateTime, Effect } from "effect";
import { COMMAND_SUPERVISION_EXTENSION_KEY } from "../src/command-supervision.ts";
import type { EngineHttpApi, EngineHttpRequest } from "../src/engine-api.ts";
import { bringUp } from "./support/service-creation.ts";

const providerId = ProviderId.make("lando");
const ctx = { providerId: "lando", remediation: "Retry.", env: {} } as const;
const metadata = {
  resolvedAt: DateTime.makeUnsafe("2026-12-01T00:00:00Z"),
  source: "container-runtime/create-preflight.test.ts",
  runtime: 4 as const,
};

type ServiceOverrides = Partial<Pick<ServicePlan, "healthcheck" | "mounts" | "extensions">>;

const service = (name: string, overrides: ServiceOverrides = {}): ServicePlan => ({
  name: ServiceName.make(name),
  type: "generic",
  provider: providerId,
  artifact: { kind: "ref", ref: "alpine:3.20" },
  environment: {},
  mounts: [],
  endpoints: [],
  routes: [],
  dependsOn: [],
  hostAliases: [],
  metadata,
  extensions: {},
  ...overrides,
});

/** The first service is valid; only the second carries the value its create request cannot hold. */
const planWithInvalidSecond = (worker: ServiceOverrides): AppPlan => {
  const web = service("web");
  const invalid = service("worker", worker);
  return {
    id: AppId.make("create-preflight"),
    valueModel: 1,
    name: "Create Preflight",
    slug: "create-preflight",
    root: AbsolutePath.make("/tmp/lando-create-preflight"),
    provider: providerId,
    services: { [web.name]: web, [invalid.name]: invalid },
    routes: [],
    stores: [],
    fileSync: [],
    metadata,
    extensions: {},
  };
};

const recordingApi = () => {
  const requests: EngineHttpRequest[] = [];
  const api: EngineHttpApi = {
    request: (request) =>
      Effect.sync(() => {
        requests.push(request);
        return { status: 500, body: "{}" };
      }),
  };
  return { api, requests };
};

const workspace = PortablePath.make("/workspace");

test.each([
  {
    case: "a plugin-contributed healthcheck interval below 1 ms",
    worker: {
      healthcheck: {
        kind: "command",
        command: ["true"],
        intervalSeconds: 0.0005,
        timeoutSeconds: 1,
        retries: 3,
      },
    },
    operation: "healthcheck.preflight",
  },
  {
    case: "two mounts at one container target",
    worker: {
      mounts: [
        { type: "bind", source: "/tmp/a", target: workspace, readOnly: false, realization: "passthrough" },
        { type: "tmpfs", target: workspace, readOnly: false },
      ],
    },
    operation: "mounts.preflight",
  },
  {
    case: "a Compose knob value the engine cannot take",
    worker: { extensions: { compose: { privileged: "sometimes" } } },
    operation: "compose.preflight",
  },
  {
    case: "a supervised stop signal Lando cannot deliver",
    worker: {
      extensions: { [COMMAND_SUPERVISION_EXTENSION_KEY]: "service-run", compose: { stop_signal: "BANANA" } },
    },
    operation: "supervision.preflight",
  },
] satisfies ReadonlyArray<{ case: string; worker: ServiceOverrides; operation: string }>)(
  "an apply whose second service has $case is refused before any engine request",
  async ({ worker, operation }) => {
    // Given
    const plan = planWithInvalidSecond(worker);
    const { api, requests } = recordingApi();

    // When
    const failure = await Effect.runPromise(Effect.flip(bringUp(plan, { api, ctx })));

    // Then
    expect(failure).toMatchObject({
      _tag: "ProviderConfigError",
      providerId: "lando",
      operation,
      message: expect.stringMatching(/^Service worker: /u),
      remediation: expect.stringMatching(/\S/u),
    });
    expect(requests).toEqual([]);
  },
);
