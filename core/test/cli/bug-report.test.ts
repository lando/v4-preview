import { describe, expect, test } from "bun:test";

import {
  CapabilityError,
  CommandConfirmationError,
  ConfigExpressionError,
  GlobalAppError,
  GlobalAutoStartError,
  LandofileEventStepFailedError,
  NotImplementedError,
  ProviderUnavailableError,
  ProxySetupError,
  ServiceStartError,
  TemplatePolicyError,
} from "@lando/sdk/errors";

import {
  buildBugReport,
  formatBugReport,
  renderJsonBugReport,
  renderPlainBugReport,
} from "../../src/cli/bug-report.ts";
import { commandErrorMessage } from "../../src/cli/compiled-runtime.ts";
import { dimBugReportDetails } from "../../src/cli/diagnostic-report.ts";

const CACHE_ROOT = "/tmp/lando-test-cache";

const ctx = (overrides: Partial<{ commandId: string; appId: string; providerId: string }> = {}) => ({
  commandId: overrides.commandId ?? "app:start",
  cacheRoot: CACHE_ROOT,
  ...(overrides.appId === undefined ? {} : { appId: overrides.appId }),
  ...(overrides.providerId === undefined ? {} : { providerId: overrides.providerId }),
});

describe("buildBugReport: envelope extraction", () => {
  test.each([
    [
      "a cause fragment within a longer sentence",
      "Download failed: connection reset",
      " connection reset ",
      "Retry.",
      "Retry.",
      "Download failed: connection reset\n connection reset ",
      "Retry.",
    ],
    [
      "contained message sentences",
      "Download failed. Connection reset. Check the proxy.",
      " Connection   reset.\nCheck the proxy. ",
      "Retry.",
      "Retry.",
      "Download failed. Connection reset. Check the proxy.",
      "Retry.",
    ],
    [
      "contained remediation",
      "Setup failed",
      "CA failed",
      "Fix the CA. Then rerun setup.",
      " Fix the CA. ",
      "Setup failed\nCA failed",
      "Fix the CA. Then rerun setup.",
    ],
    [
      "distinct texts",
      "Setup failed",
      "Download failed",
      "Retry setup.",
      "Check the proxy.",
      "Setup failed\nDownload failed",
      "Retry setup. Check the proxy.",
    ],
    [
      "download advice followed by the managed artifact repair command",
      "Couldn't download runtime.tar.gz from https://update.test: the connection was reset.",
      "Couldn't download runtime.tar.gz from https://update.test: the connection was reset.",
      "Check the network, VPN, or proxy (HTTPS_PROXY or outboundProxy). Then run `lando setup` to finish installing the Lando runtime.",
      "Check the network, VPN, or proxy (HTTPS_PROXY or outboundProxy).",
      "Couldn't download runtime.tar.gz from https://update.test: the connection was reset.",
      "Check the network, VPN, or proxy (HTTPS_PROXY or outboundProxy). Then run `lando setup` to finish installing the Lando runtime.",
    ],
  ])(
    "keeps outer-first failure text for %s",
    (_name, message, causeMessage, remediation, causeRemediation, body, expectedRemediation) => {
      const report = buildBugReport({
        error: {
          _tag: "OuterError",
          message,
          remediation,
          cause: {
            _tag: "InnerError",
            message: causeMessage,
            remediation: causeRemediation,
          },
        },
        context: ctx(),
      });
      expect(report.body).toBe(body);
      expect(report.remediation).toBe(expectedRemediation);
    },
  );

  test("renders attributed issue paths and separate remediation", () => {
    const report = buildBugReport({
      error: {
        _tag: "LandofileValidationError",
        file: "/app/.lando.local.yml",
        message: "Invalid value.",
        remediation: "Set a portable path.",
        issues: [
          {
            path: ["services", "web", "working_dir"],
            message: "Expected string.",
            source: {
              file: "/app/.lando.local.yml",
              layer: "local",
              path: ["services", "web", "working_dir"],
            },
          },
          {
            path: ["services", "web", "environment", "REGION"],
            message: "Expected string.",
            source: {
              file: "/app/.lando.local.yml",
              layer: "local",
              path: ["services", "web", "environment", 0],
            },
          },
        ],
      },
      context: ctx(),
    });
    const plain = renderPlainBugReport(report);
    expect(plain).toContain("/app/.lando.local.yml: services.web.working_dir: Expected string.");
    expect(plain).not.toContain("authored services.web.working_dir");
    expect(plain).toContain("authored services.web.environment[0]");
    expect(report.remediation).toBe("Set a portable path.");
  });
  test("escapes generic terminal controls when an arbitrary tagged error renders", () => {
    const error = {
      _tag: "ArbitraryError",
      message: "failure",
      detail: "value\u001b[31m",
      values: ["a\u001b[31m", "b"],
    };

    const plain = renderPlainBugReport(buildBugReport({ error, context: ctx() }));

    expect(plain).toContain("detail: value\\u001b[31m");
    expect(plain).toContain("values: a\\u001b[31m, b");
    expect(plain).not.toContain("\u001b");
  });

  test("preserves report-owned keys when a raw Node error carries colliding fields", () => {
    const error = Object.assign(new Error("failure"), {
      code: "ENOENT",
      syscall: "open",
      path: "/x",
      body: "spoofed body",
      logsDir: "/spoofed/logs",
      cacheDir: "/spoofed/cache",
      timestamp: "spoofed timestamp",
    });

    const envelope = buildBugReport({ error, context: ctx() });
    const plain = renderPlainBugReport(envelope);
    const json: unknown = JSON.parse(renderJsonBugReport(envelope));

    expect(json).toMatchObject({
      code: "LandoInternalError",
      body: "failure",
      logsDir: `${CACHE_ROOT}/logs`,
      cacheDir: CACHE_ROOT,
      syscall: "open",
      path: "/x",
    });
    expect(envelope.extra).toEqual([
      ["syscall", "open"],
      ["path", "/x"],
    ]);
    expect(plain.split("\n").filter((line) => line.startsWith("code:"))).toEqual([
      "code: LandoInternalError",
    ]);
    expect(plain).toContain("syscall: open");
    expect(plain).toContain("path: /x");
  });
  test("preserves expression fields when plain and JSON bug reports render", () => {
    const error = new ConfigExpressionError({
      message: "Missing expression value",
      path: ["services", "appserver", "environment", "GREETING"],
      expression: "hi-{{ app.nope }}",
      filePath: "/app/.lando.yml",
      remediation: "Fix expression",
    });
    const envelope = buildBugReport({ error, context: ctx() });
    const plain = renderPlainBugReport(envelope);
    const json: unknown = JSON.parse(renderJsonBugReport(envelope));
    for (const [key, value] of [
      ["expression", "hi-{{ app.nope }}"],
      ["path", "services.appserver.environment.GREETING"],
      ["filePath", "/app/.lando.yml"],
    ])
      expect(plain).toContain(`${key}: ${value}`);
    // The diagnostic record flattens extra fields to their display text; the envelope keeps the array.
    expect(json).toMatchObject({
      expression: "hi-{{ app.nope }}",
      path: "services.appserver.environment.GREETING",
      filePath: "/app/.lando.yml",
    });
  });

  test("appends generic scalar fields after special cases when a tagged cause has extras", () => {
    const error = {
      _tag: "Wrapper",
      message: "wrapper",
      path: "outer",
      cause: {
        _tag: "LandofileEventStepFailedError",
        message: "failed",
        event: "pre-start",
        index: 0,
        step: 1,
        path: "inner",
        expression: "API_TOKEN=secret",
        count: 2,
        ready: false,
        values: ["a", 2, true],
        object: { hidden: true },
        mixed: ["a", {}],
        infinity: Number.POSITIVE_INFINITY,
        redactionTokens: ["secret"],
      },
    };
    const envelope = buildBugReport({ error, context: ctx() });
    expect(envelope.extra).toEqual([
      ["cause", "LandofileEventStepFailedError"],
      ["event", "pre-start"],
      ["step", "1"],
      ["path", "inner"],
      ["expression", "API_TOKEN=[redacted]"],
      ["count", "2"],
      ["ready", "false"],
      ["values", "a, 2, true"],
    ]);
  });
  test("uses tagged-error _tag as the machine-readable code", () => {
    const env = buildBugReport({
      error: new NotImplementedError({
        message: "deferred",
        commandId: "meta:plugin:trust",
        remediation: "— see the current command list",
      }),
      context: ctx({ commandId: "meta:plugin:trust" }),
    });
    expect(env.code).toBe("NotImplementedError");
    expect(env.commandId).toBe("meta:plugin:trust");
  });

  test("normalizes an untagged failure to LandoInternalError", () => {
    const env = buildBugReport({ error: new Error("boom"), context: ctx() });
    expect(env.code).toBe("LandoInternalError");
    expect(env.body).toBe("boom");
  });

  test("extracts providerId from tagged provider errors", () => {
    const env = buildBugReport({
      error: new ProviderUnavailableError({
        providerId: "lando",
        operation: "podman.info",
        message: "Podman not running",
        remediation: "Install or start the `lando` provider and confirm it can perform `podman.info`.",
      }),
      context: ctx({ commandId: "app:start" }),
    });
    expect(env.providerId).toBe("lando");
  });

  test("extracts service from ServiceStartError as an extra field", () => {
    const env = buildBugReport({
      error: new ServiceStartError({
        providerId: "lando",
        operation: "bringUp.create",
        service: "web",
        message: "failed to create container",
        remediation:
          "Inspect `lando logs -s web`, fix the service configuration or image, and start the app again.",
      }),
      context: ctx({ commandId: "app:start" }),
    });
    expect(env.providerId).toBe("lando");
    const serviceEntry = env.extra.find(([key]) => key === "service");
    expect(serviceEntry).toEqual(["service", "web"]);
  });

  test("prints a ServiceStartError log tail next to the service extra", () => {
    const env = buildBugReport({
      error: new ServiceStartError({
        providerId: "lando",
        operation: "bringUp.start",
        service: "web",
        message: "Service web could not start because a dependency gate was not satisfied.",
        logTail: {
          service: "db",
          lines: ["database not accepting connections", "DATABASE_PASSWORD=hunter2"],
          truncated: true,
          exitCode: 1,
        },
        remediation:
          "Inspect `lando logs -s web`, fix the service configuration or image, and start the app again.",
      }),
      context: ctx({ commandId: "app:start" }),
    });
    expect(env.extra).toEqual(
      expect.arrayContaining([
        ["service", "web"],
        [
          "logTail (db, exit 1, truncated)",
          "database not accepting connections\nDATABASE_PASSWORD=[redacted]",
        ],
      ]),
    );
    expect(env.extra.map(([key]) => key)).not.toContain("health");
    expect(env.extra.map(([key]) => key)).not.toContain("logTail");
  });

  test("renders tabs in log tails and output tails as spaces, not escapes", () => {
    const plain = renderPlainBugReport(
      buildBugReport({
        error: new ServiceStartError({
          providerId: "lando",
          operation: "bringUp.start",
          service: "db",
          message: "Service db could not start.",
          logTail: {
            service: "db",
            lines: ["\tcommand was: mariadbd --port=3306", "ab\tcd\u001b[31m"],
            truncated: false,
          },
          remediation: "Run `lando logs -s db`.",
        }),
        context: ctx({ commandId: "app:start" }),
      }),
    );
    const step = renderPlainBugReport(
      buildBugReport({
        error: new LandofileEventStepFailedError({
          message: "Event post-start step 1 failed.",
          event: "post-start",
          index: 0,
          kind: "cmd",
          exitCode: 1,
          outputTail: "make:\terror",
          remediation: "Fix post-start step 1, then rerun the lifecycle command.",
        }),
        context: ctx(),
      }),
    );

    expect(plain).toContain("        command was: mariadbd --port=3306");
    expect(plain).toContain("ab      cd\\u001b[31m");
    expect(plain).not.toContain("\\u0009");
    expect(step).toContain("make:   error");
    expect(step).not.toContain("\\u0009");
  });

  test("omits an empty ServiceStartError log tail", () => {
    const env = buildBugReport({
      error: new ServiceStartError({
        providerId: "lando",
        operation: "bringUp.create",
        service: "web",
        message: "failed to create container",
        logTail: { service: "web", lines: [], truncated: false },
        remediation:
          "Inspect `lando logs -s web`, fix the service configuration or image, and start the app again.",
      }),
      context: ctx({ commandId: "app:start" }),
    });
    expect(env.extra.map(([key]) => key)).not.toContain("logTail");
  });

  test("extracts CapabilityError service, key, and capability as extra fields", () => {
    const env = buildBugReport({
      error: new CapabilityError({
        message: "Service web uses Compose runtime knob shm_size, which provider lando does not support.",
        service: "web",
        key: "shm_size",
        feature: "compose knob shm_size",
        capability: "composeSpec",
        providerId: "lando",
        remediation:
          "Remove shm_size from service web, or use a provider that supports it: docker (`lando setup --provider=docker`).",
      }),
      context: ctx(),
    });
    expect(env.extra).toEqual(
      expect.arrayContaining([
        ["service", "web"],
        ["key", "shm_size"],
        ["capability", "composeSpec"],
      ]),
    );
    expect(env.providerId).toBe("lando");
  });

  test("extracts event step identity and output tail from LandofileEventStepFailedError", () => {
    const env = buildBugReport({
      error: new LandofileEventStepFailedError({
        message: "Event pre-destroy step 1 failed.",
        event: "pre-destroy",
        index: 0,
        kind: "command",
        service: "web",
        exitCode: 1,
        outputTail: "Unknown canonical command app:confgi. Did you mean app:config?",
        remediation: "Fix pre-destroy step 1, then rerun the lifecycle command.",
      }),
      context: ctx({ commandId: "app:destroy" }),
    });
    expect(env.extra).toEqual(
      expect.arrayContaining([
        ["event", "pre-destroy"],
        ["step", "1"],
        ["kind", "command"],
        ["service", "web"],
        ["outputTail", "Unknown canonical command app:confgi. Did you mean app:config?"],
      ]),
    );
  });

  test("omits empty output tail and absent service from LandofileEventStepFailedError extras", () => {
    const env = buildBugReport({
      error: new LandofileEventStepFailedError({
        message: "Event post-start step 2 failed.",
        event: "post-start",
        index: 1,
        kind: "cmd",
        exitCode: 1,
        outputTail: "",
        remediation: "Fix post-start step 2, then rerun the lifecycle command.",
      }),
      context: ctx({ commandId: "app:start" }),
    });
    const keys = env.extra.map(([key]) => key);
    expect(keys).toContain("event");
    expect(keys).not.toContain("service");
    expect(keys).not.toContain("outputTail");
  });

  test("redacts env-style secrets in the body", () => {
    const env = buildBugReport({
      error: new Error("exec failed: env DATABASE_PASSWORD=hunter2 SECRET_TOKEN=abc returned 1"),
      context: ctx(),
    });
    expect(env.body).not.toContain("hunter2");
    expect(env.body).toContain("DATABASE_PASSWORD=[redacted]");
    expect(env.body).not.toContain("abc");
    expect(env.body).toContain("SECRET_TOKEN=[redacted]");
  });

  test("redacts env-style secrets in remediation", () => {
    const env = buildBugReport({
      error: {
        _tag: "NotImplementedError",
        message: "unsupported",
        remediation: "Try `lando exec -- bash -c 'echo MY_API_TOKEN=secretvalue'`",
      },
      context: ctx(),
    });
    expect(env.remediation).toBeDefined();
    expect(env.remediation).not.toContain("secretvalue");
    expect(env.remediation).toContain("MY_API_TOKEN=[redacted]");
  });

  test("surfaces wrapped GlobalAutoStartError cause tag, message, providerId, and remediation", () => {
    const env = buildBugReport({
      error: new GlobalAutoStartError({
        message: "Failed to auto-start global services (traefik) required by my-app.",
        app: "my-app",
        services: ["traefik"],
        remediation: "Run `lando setup --provider=lando`, then retry `lando start`.",
        cause: new ProviderUnavailableError({
          providerId: "docker",
          operation: "docker-api",
          message: "Docker API request failed with exit code 7.",
          remediation: "Run `lando setup --provider=lando`, then retry `lando start`.",
        }),
      }),
      context: ctx({ commandId: "app:start" }),
    });
    expect(env.code).toBe("GlobalAutoStartError");
    expect(env.body).toContain("Failed to auto-start global services (traefik) required by my-app.");
    expect(env.body).toContain("Docker API request failed with exit code 7.");
    expect(env.providerId).toBe("docker");
    expect(env.remediation).toContain("lando setup --provider=lando");
    expect(env.extra).toEqual(
      expect.arrayContaining([
        ["cause", "ProviderUnavailableError"],
        ["operation", "docker-api"],
      ]),
    );
    const text = renderPlainBugReport(env);
    expect(text).toContain("cause: ProviderUnavailableError");
    expect(text).toContain("providerId: docker");
    expect(text).not.toContain("manually");
    expect(text).not.toContain("global:start");
  });

  test("surfaces the nested provider failure behind proxy setup and global startup", () => {
    const env = buildBugReport({
      error: new ProxySetupError({
        proxyId: "traefik",
        message: "Traefik ingress setup failed.",
        remediation: "Run `lando global:start --service=traefik`.",
        cause: new GlobalAppError({
          message: "Unable to ensure global services are running.",
          operation: "ensureRunning",
          cause: new ProviderUnavailableError({
            providerId: "lando",
            operation: "bringUp.create",
            message: "Podman container create failed with HTTP 500. API_TOKEN=secret-value",
            remediation: "Inspect the managed runtime, then retry setup.",
          }),
          remediation: "Run `lando doctor`, fix the reported issue, then retry the global operation.",
        }),
      }),
      context: ctx({ commandId: "meta:setup" }),
    });
    expect(env.code).toBe("ProxySetupError");
    expect(env.body).toContain("Podman container create failed with HTTP 500.");
    expect(env.body).not.toContain("secret-value");
    expect(env.remediation).toContain("Inspect the managed runtime");
    expect(env.extra).toContainEqual(["cause", "ProviderUnavailableError"]);
    expect(env.extra).toContainEqual(["operation", "bringUp.create"]);
    expect(env.providerId).toBe("lando");
    const json = renderJsonBugReport(env);
    expect(json).toContain("bringUp.create");
    expect(json).not.toContain("secret-value");
  });

  test("retains middle tagged remediation when a foreign provider diagnostic has none", () => {
    const env = buildBugReport({
      error: new ProxySetupError({
        proxyId: "traefik",
        message: "Traefik ingress setup failed.",
        remediation: "Retry global startup after resolving the failure.",
        cause: new GlobalAppError({
          message: "Unable to ensure global services are running.",
          remediation: "Run `lando doctor` to inspect the managed runtime.",
          cause: {
            _tag: "ProviderUnavailableError",
            providerId: "lando",
            operation: "bringUp.create",
            message: "Container creation failed.",
          },
        }),
      }),
      context: ctx({ commandId: "meta:setup" }),
    });
    expect(env.remediation).toContain("Retry global startup");
    expect(env.remediation).toContain("lando doctor");
    expect(env.extra).toContainEqual(["cause", "ProviderUnavailableError"]);
  });

  test("does not leak untagged raw cause messages that contain user paths", () => {
    const env = buildBugReport({
      error: {
        _tag: "UpdatePermissionError",
        message: "Failed to schedule Windows Lando replacement.",
        remediation: "Close every running Lando process, then retry.",
        cause: new Error(String.raw`CreateProcess failed for C:\Users\Alice\lando.exe`),
      },
      context: ctx({ commandId: "meta:update" }),
    });
    expect(env.code).toBe("UpdatePermissionError");
    expect(env.body).toContain("Failed to schedule Windows Lando replacement.");
    expect(env.body).not.toContain("Alice");
    expect(env.body).not.toContain("CreateProcess");
    expect(env.extra.map(([key]) => key)).not.toContain("cause");
  });

  test("logsDir is <cacheRoot>/logs and cacheDir is <cacheRoot>", () => {
    const env = buildBugReport({ error: new Error("x"), context: ctx() });
    expect(env.cacheDir).toBe(CACHE_ROOT);
    expect(env.logsDir).toBe(`${CACHE_ROOT}/logs`);
  });
});

describe("renderPlainBugReport: stable multi-line output", () => {
  test("includes body, remediation, code, commandId, logsDir, cacheDir at minimum", () => {
    const text = renderPlainBugReport(
      buildBugReport({
        error: { _tag: "TestError", message: "something went wrong", remediation: "try again" },
        context: ctx({ commandId: "app:start" }),
      }),
    );
    expect(text).toContain("something went wrong");
    expect(text).toContain("  ↳ try again");
    expect(text).toContain("code: TestError");
    expect(text).toContain("commandId: app:start");
    expect(text).toContain(`logsDir: ${CACHE_ROOT}/logs`);
    expect(text).toContain(`cacheDir: ${CACHE_ROOT}`);
  });

  test("output never contains ANSI control sequences", () => {
    const text = renderPlainBugReport(
      buildBugReport({
        error: new Error("plain message"),
        context: ctx(),
      }),
    );
    expect(text.includes(String.fromCharCode(27))).toBe(false);
  });

  test("does not invent an Example line when the error has no remediation", () => {
    const text = commandErrorMessage({ error: new Error("boom"), additionalErrors: [] }, "app:start");
    expect(text).toContain("boom");
    expect(text).not.toContain("Example:");
  });

  test("includes appId and providerId when known", () => {
    const text = renderPlainBugReport(
      buildBugReport({
        error: new ProviderUnavailableError({
          providerId: "lando",
          operation: "podman.info",
          message: "Podman not running",
          remediation: "Install or start the `lando` provider and confirm it can perform `podman.info`.",
        }),
        context: { commandId: "app:start", appId: "mvp", cacheRoot: CACHE_ROOT },
      }),
    );
    expect(text).toContain("appId: mvp");
    expect(text).toContain("providerId: lando");
  });

  test("omits appId and providerId lines when unknown", () => {
    const text = renderPlainBugReport(buildBugReport({ error: new Error("x"), context: ctx() }));
    expect(text).not.toContain("appId:");
    expect(text).not.toContain("providerId:");
  });

  test("preserves NotImplementedError commandId as a labeled diagnostic line", () => {
    const text = renderPlainBugReport(
      buildBugReport({
        error: new NotImplementedError({
          message: "deferred",
          commandId: "meta:plugin:trust",
          remediation: "not available",
        }),
        context: ctx({ commandId: "meta:plugin:trust" }),
      }),
    );
    expect(text).toContain("code: NotImplementedError");
    expect(text).toContain("commandId: meta:plugin:trust");
  });

  test("includes CapabilityError service and key diagnostic lines", () => {
    const text = renderPlainBugReport(
      buildBugReport({
        error: new CapabilityError({
          message: "Service web uses Compose runtime knob shm_size, which provider lando does not support.",
          service: "web",
          key: "shm_size",
          feature: "compose knob shm_size",
          capability: "composeSpec",
          providerId: "lando",
          remediation:
            "Remove shm_size from service web, or use a provider that supports it: docker (`lando setup --provider=docker`).",
        }),
        context: ctx(),
      }),
    );
    expect(text).toContain("service: web");
    expect(text).toContain("key: shm_size");
  });

  test("Given a control-bearing commandId, when plain and JSON reports render, then only plain output escapes it", () => {
    // Given
    const commandId = "app:unknown\u001b[31m";
    const envelope = buildBugReport({ error: new Error("unknown"), context: ctx({ commandId }) });

    // When
    const plain = renderPlainBugReport(envelope);
    const json = renderJsonBugReport(envelope);
    const parsed: unknown = JSON.parse(json);

    // Then
    expect(plain).toContain("commandId: app:unknown\\u001b[31m");
    expect(plain).not.toContain("\u001b");
    expect(json).not.toContain("\u001b");
    expect(parsed).toMatchObject({ commandId });
  });
});

describe("dimBugReportDetails: TTY lando styling", () => {
  test("dims diagnostic details after the body and remediation", () => {
    const dim = `${String.fromCharCode(27)}[2m`;
    const dimReset = `${String.fromCharCode(27)}[22m`;
    const text = dimBugReportDetails(
      renderPlainBugReport(
        buildBugReport({
          error: { _tag: "TestError", message: "something went wrong", remediation: "try again" },
          context: ctx({ commandId: "app:start" }),
        }),
      ),
    );
    expect(text.startsWith("something went wrong\n  ↳ try again\n")).toBe(true);
    expect(text).toContain(`${dim}code: TestError${dimReset}`);
    expect(text).toContain(`${dim}commandId: app:start${dimReset}`);
    expect(text.startsWith(dim)).toBe(false);
    expect(text).not.toContain(`${dim}  ↳ try again`);
  });

  test("body stays unstyled; only diagnostic details use dim SGR", () => {
    const text = dimBugReportDetails(
      renderPlainBugReport(
        buildBugReport({
          error: new Error("plain message"),
          context: ctx(),
        }),
      ),
    );
    const lines = text.split("\n");
    expect(lines[0]).toBe("plain message");
    expect(lines[0]?.includes(String.fromCharCode(27))).toBe(false);
    expect(
      lines
        .slice(2)
        .every(
          (line) =>
            line.startsWith(`${String.fromCharCode(27)}[2m`) &&
            line.endsWith(`${String.fromCharCode(27)}[22m`),
        ),
    ).toBe(true);
  });
});

describe("renderJsonBugReport: single NDJSON line", () => {
  test("emits one valid JSON object with _tag, code, commandId, body, logsDir, cacheDir", () => {
    const line = renderJsonBugReport(
      buildBugReport({
        error: { _tag: "TestError", message: "boom", remediation: "fix it" },
        context: ctx({ commandId: "app:start" }),
      }),
    );
    expect(line.includes("\n")).toBe(false);
    const parsed = JSON.parse(line) as Record<string, unknown>;
    expect(parsed._tag).toBe("message.error");
    expect(parsed.code).toBe("TestError");
    expect(parsed.commandId).toBe("app:start");
    expect(parsed.body).toBe("boom");
    expect(parsed.remediation).toBe("fix it");
    expect(parsed.logsDir).toBe(`${CACHE_ROOT}/logs`);
    expect(parsed.cacheDir).toBe(CACHE_ROOT);
    expect(typeof parsed.timestamp).toBe("string");
  });

  test("includes appId and providerId when known", () => {
    const line = renderJsonBugReport(
      buildBugReport({
        error: new ProviderUnavailableError({
          providerId: "lando",
          operation: "podman.info",
          message: "Podman not running",
          remediation: "Install or start the `lando` provider and confirm it can perform `podman.info`.",
        }),
        context: { commandId: "app:start", appId: "mvp", cacheRoot: CACHE_ROOT },
      }),
    );
    const parsed = JSON.parse(line) as Record<string, unknown>;
    expect(parsed.appId).toBe("mvp");
    expect(parsed.providerId).toBe("lando");
  });

  test("omits unknown identity fields and supplies internal-error remediation", () => {
    const line = renderJsonBugReport(buildBugReport({ error: new Error("solo"), context: ctx() }));
    const parsed = JSON.parse(line) as Record<string, unknown>;
    expect(Object.hasOwn(parsed, "appId")).toBe(false);
    expect(Object.hasOwn(parsed, "providerId")).toBe(false);
    expect(parsed.remediation).toEqual(expect.stringContaining("--debug"));
  });

  test("redacts env-style secrets in body before serialization", () => {
    const line = renderJsonBugReport(
      buildBugReport({
        error: new Error("export FOO_TOKEN=leakedvalue && do_thing"),
        context: ctx(),
      }),
    );
    expect(line).not.toContain("leakedvalue");
    expect(line).toContain("FOO_TOKEN=[redacted]");
  });

  test("_tag is the first key in the serialized JSON", () => {
    const line = renderJsonBugReport(buildBugReport({ error: new Error("hi"), context: ctx() }));
    expect(line.startsWith('{"_tag":"message.error"')).toBe(true);
  });

  test("includes CapabilityError fields while keeping _tag first", () => {
    const line = renderJsonBugReport(
      buildBugReport({
        error: new CapabilityError({
          message: "Service web uses Compose runtime knob shm_size, which provider lando does not support.",
          service: "web",
          key: "shm_size",
          feature: "compose knob shm_size",
          capability: "composeSpec",
          providerId: "lando",
          remediation:
            "Remove shm_size from service web, or use a provider that supports it: docker (`lando setup --provider=docker`).",
        }),
        context: ctx(),
      }),
    );
    const parsed = JSON.parse(line) as Record<string, unknown>;
    expect(parsed.service).toBe("web");
    expect(parsed.key).toBe("shm_size");
    expect(parsed.capability).toBe("composeSpec");
    expect(parsed.providerId).toBe("lando");
    expect(Object.keys(parsed)[0]).toBe("_tag");
  });
});

describe("formatBugReport: dispatches on renderer mode", () => {
  test("json renderer mode returns NDJSON; plain/lando modes return multi-line text", () => {
    const error = new Error("boom");
    const context = ctx();
    const json = formatBugReport({ error, additionalErrors: [], context, rendererMode: "json" });
    const plain = formatBugReport({ error, additionalErrors: [], context, rendererMode: "plain" });
    const lando = formatBugReport({ error, additionalErrors: [], context, rendererMode: "lando" });
    expect(json.startsWith('{"_tag":"message.error"')).toBe(true);
    expect(json.includes("\n")).toBe(false);
    expect(plain).toContain("boom");
    expect(plain).toContain("commandId: app:start");
    expect(plain.includes("\n")).toBe(true);
    expect(lando).toBe(plain);
    expect(plain.includes(String.fromCharCode(27))).toBe(false);
  });
});

describe("a refused confirmation in human output", () => {
  const refused = (
    reason: "declined" | "non-interactive",
    steps: ReadonlyArray<string>,
    rendererMode: "plain" | "lando" | "json" = "plain",
  ) =>
    formatBugReport({
      error: new CommandConfirmationError({
        commandId: "db:reset",
        flag: "yes",
        reason,
        message: "This command requires confirmation.",
        remediation: "Pass --yes.",
        steps,
      }),
      context: ctx({ commandId: "db:reset" }),
      rendererMode,
      additionalErrors: [],
    });

  test.each(["plain", "lando"] as const)(
    "%s output lists what would have happened between the message and the fix",
    (mode) => {
      const report = refused("non-interactive", ["Snapshot database", "Reset\ndatabase\u001b[2J"], mode);
      expect(report.split("\n").slice(0, 5)).toEqual([
        "This command requires confirmation.",
        "This would:",
        "  - Snapshot database",
        "  - Reset database\\u001b[2J",
        "  ↳ Pass --yes.",
      ]);
      expect(report).not.toContain("steps:");
    },
  );

  test("a person who declined just read the steps, so they are not repeated", () => {
    const report = refused("declined", ["Reset database"]);
    expect(report).not.toContain("This would:");
    expect(report).not.toContain("Reset database");
  });

  test("the list stays short however many steps the command names", () => {
    const report = refused(
      "non-interactive",
      Array.from({ length: 50 }, () => "x".repeat(5_000)),
    );
    expect(report).toContain("  - and 30 more\n");
    expect(report.length).toBeLessThan(8_000);
  });

  test("the json renderer keeps its steps field", () => {
    expect(JSON.parse(refused("non-interactive", ["Reset database"], "json"))).toMatchObject({
      steps: "Reset database",
    });
  });
});

describe("a template's host exposure in a human report", () => {
  const report = (location: string) =>
    Bun.stripANSI(
      formatBugReport({
        error: new TemplatePolicyError({
          message: "The Lando part requires project approval for its host exposure.",
          remediation: "Review the listed declarations before applying the fragment.",
          hostExposures: [location],
        }),
        additionalErrors: [],
        context: ctx({ commandId: "apps:create" }),
        rendererMode: "plain",
      }),
    );

  test.each([
    "secret-file: services.<redacted>.secrets",
    "secret-file: services.<redacted>.secrets.0",
    "secret-file: services.<redacted>.build.secrets",
    "secret-file: services.<redacted>.build.secrets.0",
    "secret-file: secrets.<redacted>.file",
    "bind-mount: configs.<redacted>.file",
    "env-file: services.<redacted>.env_file",
    "env-file: serviceDefaults.env_file.0",
    "build-context: services.<redacted>.build",
    "build-context: services.<redacted>.build.context",
    "container-security: services.<redacted>.logging",
  ])("names %s", (location) => {
    expect(report(location)).toContain(`  - ${location}`);
    expect(report(location)).not.toContain("Additional exposure locations omitted.");
  });

  test.each([
    "secret-file: secrets.deploy-key.file",
    "bind-mount: configs.deploy-key.file",
    "secret-file: secrets.<redacted>.file.deploy-key",
    "secret-file: services.<redacted>.secrets.deploy-key",
    "secret-file: secrets.<redacted>.file: /home/me/deploy-key",
    "env-file: services.<redacted>.env_file: /home/me/deploy-key",
    "build-context: services.deploy-key.build",
  ])("leaves out %s, which holds a real name", (location) => {
    expect(report(location)).not.toContain("deploy-key");
    expect(report(location)).toContain("Additional exposure locations omitted.");
  });
});
