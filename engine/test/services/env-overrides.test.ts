import { describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConfigError } from "@lando/sdk/errors";
import { mergeLandofiles } from "@lando/sdk/landofile";
import { AbsolutePath, ProviderId } from "@lando/sdk/schema";
import { ConfigService } from "@lando/sdk/services";
import { Cause, Effect, Exit } from "effect";
import { resolveProviderSelection } from "../../src/providers/precedence.ts";
import * as LandoConfigService from "../../src/services/config.ts";

/**
 * Runs `body` with a temp `LANDO_USER_CONF_ROOT` and a clean slate of
 * `LANDO_CONFIG__*` env vars, restoring the previous environment afterwards.
 * The temp root isolates the loaded `config.yml`.
 */
const withEnv = async <T>(vars: Record<string, string>, body: (dir: string) => Promise<T>): Promise<T> => {
  const dir = await mkdtemp(join(tmpdir(), "lando-env-overrides-"));
  const touched = new Set<string>([
    "LANDO_USER_CONF_ROOT",
    "LANDO_USER_DATA_ROOT",
    "LANDO_NOTIFY_ENABLED",
    "LANDO_NOTIFY_THRESHOLD_MS",
    "LANDO_NOTIFY_COMMANDS",
    "LANDO_TLS_CA_CERTS",
    "LANDO_SERVICE_DEFAULTS_TLS_CA_INHERIT",
    "LANDO_SERVICE_DEFAULTS_OUTBOUND_PROXY_INHERIT",
    "LANDO_ROUTER_HTTP_PORT",
    "LANDO_ROUTER_HTTPS_PORT",
    "LANDO_ROUTER_BIND_ADDRESS",
    "LANDO_ROUTER_HTTP_FALLBACKS",
    "LANDO_ROUTER_HTTPS_FALLBACKS",
    "LANDO_SERVICE_DEFAULTS_ENVIRONMENT",
    "LANDO_SERVICE_DEFAULTS_LABELS",
    "LANDO_APP_ENV",
    "LANDO_APP_LABELS",
    ...Object.keys(vars),
  ]);
  // Also clear any pre-existing LANDO_CONFIG__ vars so the test is hermetic.
  for (const name of Object.keys(process.env)) {
    if (name.startsWith("LANDO_CONFIG__")) touched.add(name);
  }
  const previous = new Map<string, string | undefined>();
  for (const name of touched) previous.set(name, process.env[name]);
  try {
    for (const name of touched) {
      delete process.env[name];
    }
    process.env.LANDO_USER_CONF_ROOT = dir;
    for (const [name, value] of Object.entries(vars)) process.env[name] = value;
    return await body(dir);
  } finally {
    for (const [name, value] of previous) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    await rm(dir, { recursive: true, force: true });
  }
};

const writeConfig = (dir: string, lines: ReadonlyArray<string>): Promise<void> =>
  writeFile(join(dir, "config.yml"), [...lines, ""].join("\n"));

const loadConfig = () =>
  Effect.runPromise(
    Effect.flatMap(ConfigService, (configService) => configService.load).pipe(
      Effect.provide(LandoConfigService.layer),
    ),
  );

describe("LANDO_CONFIG__ generic env overlay", () => {
  test("removed appEnv and appLabels paths cannot re-enter via friendly or generic overlay", async () => {
    await withEnv(
      {
        LANDO_APP_ENV: '{"FROM_OLD":"yes"}',
        LANDO_APP_LABELS: '{"com.example.old":"yes"}',
        LANDO_CONFIG__app_env: '{"FROM_GENERIC":"yes"}',
        LANDO_CONFIG__app_labels: '{"com.example.generic":"yes"}',
      },
      async (dir) => {
        await writeConfig(dir, ["serviceDefaults:", "  environment:", "    FROM_FILE: yes"]);
        const config = await loadConfig();
        expect(config.serviceDefaults?.environment).toEqual({ FROM_FILE: "yes" });
        expect(config).not.toHaveProperty("appEnv");
        expect(config).not.toHaveProperty("appLabels");
      },
    );
  });

  test("canonical app default overrides replace the complete file maps", async () => {
    await withEnv(
      {
        LANDO_SERVICE_DEFAULTS_ENVIRONMENT: '{"FROM_ENV":"yes"}',
        LANDO_SERVICE_DEFAULTS_LABELS: '{"com.example.source":"environment"}',
      },
      async (dir) => {
        await writeConfig(dir, [
          "serviceDefaults:",
          "  environment:",
          "    FROM_FILE: yes",
          "  labels:",
          "    com.example.source: file",
          "    com.example.file-only: yes",
        ]);

        const config = await loadConfig();

        expect(config.serviceDefaults?.environment).toEqual({ FROM_ENV: "yes" });
        expect(config.serviceDefaults?.labels).toEqual({ "com.example.source": "environment" });
      },
    );
  });

  test("env overlay overrides a scalar from config.yml (env > file)", async () => {
    await withEnv({ LANDO_CONFIG__default_provider: "podman" }, async (dir) => {
      await writeConfig(dir, ["defaultProvider: docker"]);
      const config = await loadConfig();
      expect(config.defaultProvider).toBe(ProviderId.make("podman"));
    });
  });

  test("UPPER_SNAKE segment maps to camelCase key", async () => {
    await withEnv({ LANDO_CONFIG__DEFAULT_PROVIDER: "podman" }, async (dir) => {
      await writeConfig(dir, ["defaultProvider: docker"]);
      const config = await loadConfig();
      expect(config.defaultProvider).toBe(ProviderId.make("podman"));
    });
  });

  test("__ delimits a nested path (telemetry.enabled)", async () => {
    await withEnv({ LANDO_CONFIG__telemetry__enabled: "true" }, async () => {
      const config = await loadConfig();
      expect(config.telemetry.enabled).toBe(true);
    });
  });

  for (const [value, expected] of [
    ["1", true],
    ["0", false],
    ["true", true],
    ["false", false],
  ] as const) {
    test(`telemetry.enabled env overlay ${value} resolves to ${expected}`, async () => {
      await withEnv({ LANDO_CONFIG__telemetry__enabled: value }, async () => {
        const config = await loadConfig();
        expect(config.telemetry.enabled).toBe(expected);
      });
    });
  }

  test("JSON-parseable values are parsed into objects", async () => {
    await withEnv({ LANDO_CONFIG__telemetry: '{"enabled":true}' }, async () => {
      const config = await loadConfig();
      expect(config.telemetry.enabled).toBe(true);
    });
  });

  test("a null literal sets defaultProvider to null", async () => {
    await withEnv({ LANDO_CONFIG__default_provider: "null" }, async (dir) => {
      await writeConfig(dir, ["defaultProvider: docker"]);
      const config = await loadConfig();
      expect(config.defaultProvider).toBeNull();
    });
  });

  test("an empty defaultProvider overlay clears the provider default", async () => {
    await withEnv({ LANDO_CONFIG__default_provider: "" }, async (dir) => {
      await writeConfig(dir, ["defaultProvider: docker"]);
      const config = await loadConfig();
      expect(config.defaultProvider).toBeNull();
    });
  });

  test("non-JSON values are kept as raw strings", async () => {
    await withEnv({ LANDO_CONFIG__default_provider: "podman" }, async () => {
      const config = await loadConfig();
      expect(config.defaultProvider).toBe(ProviderId.make("podman"));
    });
  });

  test("no LANDO_CONFIG__ vars leaves config.yml values intact (file > defaults)", async () => {
    await withEnv({}, async (dir) => {
      await writeConfig(dir, ["defaultProvider: docker"]);
      const config = await loadConfig();
      expect(config.defaultProvider).toBe(ProviderId.make("docker"));
    });
  });

  test("missing config.yml and no env vars falls back to defaults", async () => {
    await withEnv({}, async (dir) => {
      const config = await loadConfig();
      expect(config.userConfRoot === dir).toBe(true);
      expect(config.telemetry.enabled).toBe(true);
      // An unauthored provider stays absent so selection can tell it from an authored `lando`.
      expect(config.defaultProvider).toBeUndefined();
    });
  });

  test("LANDO_USER_CONF_ROOT continues to resolve the config root", async () => {
    await withEnv({}, async (dir) => {
      const config = await loadConfig();
      expect(config.userConfRoot === dir).toBe(true);
    });
  });

  test("root env vars override config.yml root values", async () => {
    await withEnv({ LANDO_USER_DATA_ROOT: "/tmp/lando-env-data" }, async (dir) => {
      await writeConfig(dir, ["userDataRoot: /tmp/lando-file-data", "userConfRoot: /tmp/lando-file-conf"]);
      const config = await loadConfig();
      expect(config.userDataRoot).toBe(AbsolutePath.make("/tmp/lando-env-data"));
      expect(config.userConfRoot).toBe(AbsolutePath.make(dir));
    });
  });

  test("LANDO_CONFIG__user_conf_root selects the config.yml root and reported root", async () => {
    await withEnv({ LANDO_CONFIG__user_conf_root: "" }, async (envRoot) => {
      const overlayRoot = await mkdtemp(join(tmpdir(), "lando-env-overrides-overlay-"));
      try {
        delete process.env.LANDO_USER_CONF_ROOT;
        process.env.LANDO_CONFIG__user_conf_root = overlayRoot;
        await writeConfig(envRoot, ["defaultProvider: docker"]);
        await writeConfig(overlayRoot, ["defaultProvider: podman"]);

        const config = await loadConfig();

        expect(config.userConfRoot).toBe(AbsolutePath.make(overlayRoot));
        expect(config.defaultProvider).toBe(ProviderId.make("podman"));
      } finally {
        await rm(overlayRoot, { recursive: true, force: true });
      }
    });
  });
});

describe("notify environment overrides", () => {
  test("canonical aliases map false, zero, and a JSON array to typed notify config", async () => {
    await withEnv(
      {
        LANDO_NOTIFY_ENABLED: "false",
        LANDO_NOTIFY_THRESHOLD_MS: "0",
        LANDO_NOTIFY_COMMANDS: '["app:info","app:logs"]',
      },
      async () => {
        const config = await loadConfig();

        expect(config.notify).toEqual({
          enabled: false,
          thresholdMs: 0,
          commands: ["app:info", "app:logs"],
        });
      },
    );
  });

  test("notify aliases agreeing with generic overlays are accepted", async () => {
    await withEnv(
      {
        LANDO_NOTIFY_ENABLED: "false",
        LANDO_CONFIG__notify__enabled: "false",
        LANDO_NOTIFY_THRESHOLD_MS: "0",
        LANDO_CONFIG__notify__threshold_ms: "0",
        LANDO_NOTIFY_COMMANDS: '["app:logs"]',
        LANDO_CONFIG__notify__commands: '["app:logs"]',
      },
      async () => {
        const config = await loadConfig();

        expect(config.notify).toEqual({
          enabled: false,
          thresholdMs: 0,
          commands: ["app:logs"],
        });
      },
    );
  });

  test("malformed canonical alias values fail through ConfigError decode", async () => {
    await withEnv({ LANDO_NOTIFY_COMMANDS: "app:info" }, async () => {
      const exit = await Effect.runPromiseExit(
        Effect.flatMap(ConfigService, (configService) => configService.load).pipe(
          Effect.provide(LandoConfigService.layer),
        ),
      );

      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        const failure = Cause.findErrorOption(exit.cause);
        expect(failure._tag).toBe("Some");
        if (failure._tag === "Some") expect(failure.value).toBeInstanceOf(ConfigError);
      }
    });
  });
});

describe("router environment overrides", () => {
  test("canonical aliases map ports, bind, and JSON fallback arrays to typed router config", async () => {
    await withEnv(
      {
        LANDO_ROUTER_HTTP_PORT: "9080",
        LANDO_ROUTER_HTTPS_PORT: "9443",
        LANDO_ROUTER_BIND_ADDRESS: "0.0.0.0",
        LANDO_ROUTER_HTTP_FALLBACKS: "[9000,9001]",
        LANDO_ROUTER_HTTPS_FALLBACKS: "[9444,9445]",
      },
      async () => {
        // Given / When
        const config = await loadConfig();
        // Then
        expect(Reflect.get(config, "router")).toMatchObject({
          httpPort: 9080,
          httpsPort: 9443,
          bindAddress: "0.0.0.0",
          httpFallbacks: [9000, 9001],
          httpsFallbacks: [9444, 9445],
        });
      },
    );
  });

  test("router aliases agreeing with generic overlays are accepted", async () => {
    await withEnv(
      {
        LANDO_ROUTER_HTTP_PORT: "9080",
        LANDO_CONFIG__router__http_port: "9080",
        LANDO_ROUTER_HTTPS_PORT: "9443",
        LANDO_CONFIG__router__https_port: "9443",
        LANDO_ROUTER_BIND_ADDRESS: "0.0.0.0",
        LANDO_CONFIG__router__bind_address: "0.0.0.0",
        LANDO_ROUTER_HTTP_FALLBACKS: "[9000,9001]",
        LANDO_CONFIG__router__http_fallbacks: "[9000,9001]",
        LANDO_ROUTER_HTTPS_FALLBACKS: "[9444,9445]",
        LANDO_CONFIG__router__https_fallbacks: "[9444,9445]",
      },
      async () => {
        // Given / When
        const config = await loadConfig();
        // Then
        expect(Reflect.get(config, "router")).toMatchObject({
          httpPort: 9080,
          httpsPort: 9443,
          bindAddress: "0.0.0.0",
          httpFallbacks: [9000, 9001],
          httpsFallbacks: [9444, 9445],
        });
      },
    );
  });

  test("canonical router env aliases override config.yml router ports", async () => {
    await withEnv(
      {
        LANDO_ROUTER_HTTP_PORT: "9080",
        LANDO_ROUTER_HTTPS_PORT: "9443",
      },
      async (dir) => {
        await writeConfig(dir, ["router:", "  httpPort: 80", "  httpsPort: 443"]);

        const config = await loadConfig();

        expect(Reflect.get(config, "router")).toMatchObject({
          httpPort: 9080,
          httpsPort: 9443,
        });
      },
    );
  });

  test("malformed canonical alias values fail through ConfigError decode", async () => {
    await withEnv({ LANDO_ROUTER_HTTP_FALLBACKS: "80,8080" }, async () => {
      // Given / When
      const exit = await Effect.runPromiseExit(
        Effect.flatMap(ConfigService, (configService) => configService.load).pipe(
          Effect.provide(LandoConfigService.layer),
        ),
      );
      // Then
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        const failure = Cause.findErrorOption(exit.cause);
        expect(failure._tag).toBe("Some");
        if (failure._tag === "Some") expect(failure.value).toBeInstanceOf(ConfigError);
      }
    });
  });
});

describe("service inherit environment overrides", () => {
  for (const [name, configLines, select] of [
    [
      "LANDO_SERVICE_DEFAULTS_TLS_CA_INHERIT",
      ["serviceDefaults:", "  tls:", "    ca:", "      inherit: false"],
      (config: Awaited<ReturnType<typeof loadConfig>>) => config.serviceDefaults?.tls?.ca?.inherit,
    ],
    [
      "LANDO_SERVICE_DEFAULTS_OUTBOUND_PROXY_INHERIT",
      ["serviceDefaults:", "  outboundProxy:", "    inherit: false"],
      (config: Awaited<ReturnType<typeof loadConfig>>) => config.serviceDefaults?.outboundProxy?.inherit,
    ],
  ] as const) {
    for (const value of ["true", "false"] as const) {
      test(`${name} maps ${value} to a typed boolean`, async () => {
        await withEnv({ [name]: value }, async (dir) => {
          await writeConfig(dir, [
            ...configLines.slice(0, -1),
            configLines[configLines.length - 1].replace("false", String(value === "false")),
          ]);

          const config = await loadConfig();

          expect(select(config)).toBe(value === "true");
        });
      });
    }

    test(`${name} absent leaves config.yml intact`, async () => {
      await withEnv({}, async (dir) => {
        await writeConfig(dir, configLines);

        const config = await loadConfig();

        expect(select(config)).toBe(false);
      });
    });

    test(`${name} agrees with its equivalent generic overlay`, async () => {
      const genericName =
        name === "LANDO_SERVICE_DEFAULTS_TLS_CA_INHERIT"
          ? "LANDO_CONFIG__service_defaults__tls__ca__inherit"
          : "LANDO_CONFIG__service_defaults__outbound_proxy__inherit";
      await withEnv({ [genericName]: "true", [name]: "true" }, async () => {
        const config = await loadConfig();

        expect(select(config)).toBe(true);
      });
    });

    test(`${name} rejects malformed values with actionable ConfigError context`, async () => {
      await withEnv({ [name]: "sometimes" }, async (dir) => {
        const exit = await Effect.runPromiseExit(
          Effect.flatMap(ConfigService, (configService) => configService.load).pipe(
            Effect.provide(LandoConfigService.layer),
          ),
        );

        expect(Exit.isFailure(exit)).toBe(true);
        if (Exit.isFailure(exit)) {
          const failure = Cause.findErrorOption(exit.cause);
          expect(failure._tag).toBe("Some");
          if (failure._tag === "Some") {
            expect(failure.value).toBeInstanceOf(ConfigError);
            if (failure.value instanceof ConfigError) {
              expect(failure.value.message).toContain(name);
              expect(failure.value.message).toContain("environment override");
              expect(failure.value.issues?.[0]?.path).toEqual([
                "serviceDefaults",
                ...(name === "LANDO_SERVICE_DEFAULTS_TLS_CA_INHERIT" ? ["tls", "ca"] : ["outboundProxy"]),
                "inherit",
              ]);
              expect(failure.value.remediation).toContain(`Set ${name} to "true" or "false", or unset it.`);
              expect(failure.value.path).toBe(join(dir, "config.yml"));
            }
          }
        }
      });
    });
  }

  test("the helper clears ambient variables", async () => {
    const name = "LANDO_SERVICE_DEFAULTS_TLS_CA_INHERIT";
    const previous = process.env[name];
    process.env[name] = "true";
    try {
      await withEnv({}, async (dir) => {
        await writeConfig(dir, ["serviceDefaults:", "  tls:", "    ca:", "      inherit: false"]);

        const config = await loadConfig();

        expect(config.serviceDefaults?.tls?.ca?.inherit).toBe(false);
      });
    } finally {
      if (previous === undefined) delete process.env[name];
      else process.env[name] = previous;
    }
  });

  test("LANDO_TLS_CA_CERTS remains outside the config overlay", async () => {
    await withEnv({ LANDO_TLS_CA_CERTS: '["/env.pem"]' }, async (dir) => {
      await writeConfig(dir, ["tls:", "  ca:", '    certs: ["/file.pem"]']);

      const config = await loadConfig();

      expect(config.tls?.ca?.certs).toEqual(["/file.pem"]);
    });
  });
});

describe("precedence chain: command flag > env", () => {
  test("a command flag wins over an env-resolved provider", () => {
    const resolution = resolveProviderSelection({
      flag: ProviderId.make("docker"),
      env: ProviderId.make("podman"),
      config: ProviderId.make("lando"),
      capabilityDefault: ProviderId.make("lando"),
    });
    expect(resolution.providerId).toBe(ProviderId.make("docker"));
    expect(resolution.source).toBe("flag");
  });

  test("env wins over config when no flag is present", () => {
    const resolution = resolveProviderSelection({
      env: ProviderId.make("podman"),
      config: ProviderId.make("lando"),
      capabilityDefault: ProviderId.make("lando"),
    });
    expect(resolution.providerId).toBe(ProviderId.make("podman"));
    expect(resolution.source).toBe("env");
  });

  test(".lando.local.yml overrides the main Landofile during merge", () => {
    const merged = mergeLandofiles([{ name: "demo", config: { php: "8.1" } }, { config: { php: "8.3" } }]);
    expect(merged).toEqual({ name: "demo", config: { php: "8.3" } });
  });

  test("the main Landofile wins over implicit defaults (lowest precedence)", () => {
    const merged = mergeLandofiles([{ name: "demo" }]);
    expect(merged).toEqual({ name: "demo" });
  });
});
