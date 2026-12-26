import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import tls from "node:tls";
import { acquireColdConfig } from "@lando/paths";
import { type ConfigError, ProviderUnavailableError } from "@lando/sdk/errors";
import {
  HostEnvironment,
  RuntimeNetworkSettings,
  type RuntimeNetworkSettingsShape,
  RuntimeProviderRegistry,
} from "@lando/sdk/services";
import { TestRuntimeProvider } from "@lando/sdk/test";
import { Effect, Layer, Result } from "effect";
import { TestClock } from "effect/testing";
import { type GlobalConfigSnapshot, GlobalConfigSources, layerWith } from "../../src/services/config.ts";
import { plan, registryLayer } from "./fixtures/error-registry.ts";

const SHELL_PROXY = { HTTPS_PROXY: "http://shell.example:3128", ALL_PROXY: "http://shell.example:3128" };
const [ROOT = ""] = tls.rootCertificates;

/** The test clock stands at 0, so this is the time the settings were resolved. */
const NOTHING = { configReadAt: 0 };

/** What a provider sees when it is built under this config and shell. */
const settingsFor = async (input: {
  readonly config?: Readonly<Record<string, unknown>>;
  readonly env?: Readonly<Record<string, string>>;
  readonly envSource?: boolean;
  readonly configLayer?: Layer.Layer<GlobalConfigSources | GlobalConfigSnapshot, ConfigError>;
}): Promise<RuntimeNetworkSettingsShape | undefined> => {
  const env = { ...SHELL_PROXY, ...input.env };
  const seen: Array<RuntimeNetworkSettingsShape | undefined> = [];
  await Effect.runPromise(
    Effect.flatMap(RuntimeProviderRegistry, (registry) => registry.select(plan)).pipe(
      Effect.provide(
        registryLayer(TestRuntimeProvider, {
          ...(input.config === undefined ? {} : { config: input.config }),
          contribution: {
            make: Effect.fnUntraced(function* () {
              seen.push(yield* RuntimeNetworkSettings);
              return TestRuntimeProvider;
            }),
          },
        }).pipe(
          Layer.provide(
            input.configLayer ??
              Layer.succeed(GlobalConfigSources, {
                env,
                sources: { user: true, env: input.envSource ?? true },
              }),
          ),
        ),
      ),
      Effect.provideService(HostEnvironment, env),
      Effect.provide(TestClock.layer()),
    ),
  );
  expect(seen).toHaveLength(1);
  return seen[0];
};

const withPem = async <A>(run: (path: string) => Promise<A>): Promise<A> => {
  const root = await mkdtemp(join(tmpdir(), "lando-runtime-network-"));
  try {
    const path = join(root, "corp.pem");
    await Bun.write(path, ROOT);
    return await run(path);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
};

test("a shell proxy alone gives the runtime no settings", async () => {
  expect(await settingsFor({})).toEqual(NOTHING);
  expect(await settingsFor({ config: { registryMirrors: {}, tls: { ca: {} } } })).toEqual(NOTHING);
});

test("a provider built later still gets the time the config was read", async () => {
  const inputs = { env: {}, sources: { user: false, env: false } };
  const { coldConfig } = acquireColdConfig(inputs);
  expect(coldConfig.readAt).toBeGreaterThan(0);
  expect(await settingsFor({ configLayer: layerWith({ ...inputs, coldConfig }) })).toEqual({
    configReadAt: coldConfig.readAt,
  });
});

test("the configured proxy and mirrors reach the provider without the shell's proxy", async () => {
  const settings = await settingsFor({
    config: {
      outboundProxy: { http: "http://proxy.corp:8080", noProxy: ["corp.example"] },
      registryMirrors: { "docker.io": ["mirror.gcr.io"] },
    },
  });
  expect(settings).toEqual({
    ...NOTHING,
    proxy: { http: "http://proxy.corp:8080", noProxy: ["corp.example"] },
    registryMirrors: { "docker.io": ["mirror.gcr.io"] },
  });
});

test("a proxy set to null still decides, so the shell's proxy does not", async () => {
  const settings = await settingsFor({ config: { outboundProxy: { https: null } } });
  expect(settings).toEqual({ ...NOTHING, proxy: { noProxy: [] } });
});

test("certificates come from config and LANDO_TLS_CA_CERTS", () =>
  withPem(async (path) => {
    const configured = await settingsFor({ config: { tls: { ca: { certs: [path], trustHost: false } } } });
    expect(configured?.ca?.trustHost).toBe(false);
    expect(await Effect.runPromise(configured?.ca?.certificates ?? Effect.succeed([]))).toEqual([ROOT]);

    const env = { LANDO_TLS_CA_CERTS: JSON.stringify([path]) };
    const variable = await settingsFor({ env });
    expect(variable?.ca?.trustHost).toBe(true);
    expect(await Effect.runPromise(variable?.ca?.certificates ?? Effect.succeed([]))).toEqual([ROOT]);
    expect(await settingsFor({ env, envSource: false })).toEqual(NOTHING);
  }));

test.each([
  ["a missing file", { LANDO_TLS_CA_CERTS: '["/nonexistent/corp.pem"]' }, "/nonexistent/corp.pem"],
  ["a malformed list", { LANDO_TLS_CA_CERTS: "corp.pem" }, "JSON array"],
])(
  "%s fails when the certificates are read, not when the provider is built",
  async (_name, env, expected) => {
    const settings = await settingsFor({ env });
    const read = await Effect.runPromise(Effect.result(settings?.ca?.certificates ?? Effect.succeed([])));
    if (Result.isSuccess(read)) throw new Error("Expected the certificates to be unreadable");
    expect(read.failure).toBeInstanceOf(ProviderUnavailableError);
    expect(read.failure.message).toContain(expected);
    expect(read.failure.remediation).toContain("LANDO_TLS_CA_CERTS");
  },
);

test("a provider failure never shows the configured proxy password, and a short user name spoils no word", async () => {
  const password = "s3cret-proxy-word";
  const result = await Effect.runPromise(
    Effect.flatMap(RuntimeProviderRegistry, (registry) => Effect.result(registry.select(plan))).pipe(
      Effect.provide(
        registryLayer(TestRuntimeProvider, {
          config: { outboundProxy: { https: `http://me:${password}@proxy.corp:8080` } },
          contribution: {
            make: () =>
              Effect.fail(
                new ProviderUnavailableError({
                  providerId: plan.provider,
                  operation: "make",
                  message: `the runtime proxy refused ${password}`,
                  remediation: "Retry.",
                }),
              ),
          },
        }),
      ),
    ),
  );
  if (Result.isSuccess(result)) throw new Error("Expected provider failure");
  expect(result.failure.message).toBe("the runtime proxy refused [redacted]");
});
