import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Result } from "effect";
import { type ConfigOptions, config } from "../../src/operations/config.ts";
import { CommandWarnings, makeCommandWarnings } from "../../src/services/command-warnings.ts";
import { GlobalConfigSources } from "../../src/services/config.ts";
import * as Events from "../../src/services/event-service.ts";

let root = "";
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "lando-router-port-config-"));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const run = (options: ConfigOptions, env: Record<string, string> = {}) => {
  const warnings = makeCommandWarnings();
  return Effect.runPromise(
    Effect.gen(function* () {
      const result = yield* config(options).pipe(Effect.result);
      return { result, warnings: yield* warnings.list };
    }).pipe(
      Effect.provideService(GlobalConfigSources, {
        env,
        host: {},
        rootOverrides: { userConfRoot: root },
        sources: { user: true, env: true },
      }),
      Effect.provideService(CommandWarnings, warnings),
      Effect.provide(Events.layerRuntime),
    ),
  );
};

describe("global config router port pair validation", () => {
  test.each([
    { label: "httpPort 443", yaml: "router:\n  httpPort: 443\n", paths: ["router.httpPort"] },
    { label: "httpsPort 80", yaml: "router:\n  httpsPort: 80\n", paths: ["router.httpsPort"] },
    {
      label: "equal ports 8080/8080",
      yaml: "router:\n  httpPort: 8080\n  httpsPort: 8080\n",
      paths: ["router.httpsPort"],
    },
    {
      label: "swapped 443/80",
      yaml: "router:\n  httpPort: 443\n  httpsPort: 80\n",
      paths: ["router.httpPort", "router.httpsPort"],
    },
  ])("config validate refuses $label in config.yml", async ({ yaml, paths }) => {
    const file = join(root, "config.yml");
    await writeFile(file, yaml);
    const { result } = await run({ subcommand: "validate" });
    expect(Result.isFailure(result)).toBe(true);
    if (Result.isSuccess(result)) return;
    expect(result.failure._tag).toBe("ConfigError");
    const issues = "issues" in result.failure ? (result.failure.issues ?? []) : [];
    expect(issues.map((issue) => issue.path.join("."))).toEqual([...paths]);
    for (const issue of issues) {
      expect(issue.message).toContain("router.httpPort");
      expect(issue.message).toContain("router.httpsPort");
      expect(issue.source).toMatchObject({ layer: "config-file", file });
    }
  });

  test.each([
    {
      label: "LANDO_ROUTER_HTTP_PORT=443",
      env: { LANDO_ROUTER_HTTP_PORT: "443" },
      variable: "LANDO_ROUTER_HTTP_PORT",
      path: ["router", "httpPort"],
    },
    {
      label: "LANDO_ROUTER_HTTPS_PORT=80",
      env: { LANDO_ROUTER_HTTPS_PORT: "80" },
      variable: "LANDO_ROUTER_HTTPS_PORT",
      path: ["router", "httpsPort"],
    },
    {
      label: "equal ports via env",
      env: { LANDO_ROUTER_HTTP_PORT: "8080", LANDO_ROUTER_HTTPS_PORT: "8080" },
      variable: "LANDO_ROUTER_HTTPS_PORT",
      path: ["router", "httpsPort"],
    },
  ])("config validate refuses $label with env attribution", async ({ env, variable, path }) => {
    const { result } = await run({ subcommand: "validate" }, env);
    expect(Result.isFailure(result)).toBe(true);
    if (Result.isSuccess(result)) return;
    expect(result.failure._tag).toBe("ConfigError");
    const issues = "issues" in result.failure ? (result.failure.issues ?? []) : [];
    expect(issues).toMatchObject([
      {
        path,
        source: { layer: "env", variable, path },
      },
    ]);
    expect(issues[0]?.message).toContain("router.httpPort");
    expect(issues[0]?.message).toContain("router.httpsPort");
  });

  test("equal ports blame the environment override, not the file it clashes with", async () => {
    await writeFile(join(root, "config.yml"), "router:\n  httpsPort: 8443\n");
    const { result } = await run({ subcommand: "validate" }, { LANDO_ROUTER_HTTP_PORT: "8443" });
    expect(Result.isFailure(result)).toBe(true);
    if (Result.isSuccess(result)) return;
    expect("issues" in result.failure ? result.failure.issues : []).toMatchObject([
      {
        path: ["router", "httpPort"],
        source: { layer: "env", variable: "LANDO_ROUTER_HTTP_PORT" },
        suggestion: expect.stringContaining("Unset LANDO_ROUTER_HTTP_PORT"),
      },
    ]);
  });

  test("config set refuses router.httpPort 443 and leaves config.yml unchanged", async () => {
    const file = join(root, "config.yml");
    const before = "router:\n  httpPort: 8080\n";
    await writeFile(file, before);
    const { result, warnings } = await run({ subcommand: "set", key: "router.httpPort", value: "443" });
    expect(Result.isFailure(result)).toBe(true);
    if (Result.isFailure(result)) {
      expect(result.failure._tag).toBe("LandofileWriteValidationError");
      const issues = "issues" in result.failure ? (result.failure.issues ?? []) : [];
      expect(issues).toMatchObject([{ path: ["router", "httpPort"] }]);
      expect(issues[0]?.message).toContain("router.httpPort");
      expect(issues[0]?.message).toContain("router.httpsPort");
    }
    expect(warnings).toEqual([]);
    expect(await readFile(file, "utf8")).toBe(before);
  });

  test("config set refuses setting router.httpsPort equal to existing router.httpPort", async () => {
    const file = join(root, "config.yml");
    const before = "router:\n  httpPort: 8080\n";
    await writeFile(file, before);
    const { result } = await run({ subcommand: "set", key: "router.httpsPort", value: "8080" });
    expect(Result.isFailure(result)).toBe(true);
    if (Result.isFailure(result)) {
      expect(result.failure._tag).toBe("LandofileWriteValidationError");
      const issues = "issues" in result.failure ? (result.failure.issues ?? []) : [];
      expect(issues).toMatchObject([{ path: ["router", "httpsPort"] }]);
      expect(issues[0]?.message).toContain("router.httpPort");
      expect(issues[0]?.message).toContain("router.httpsPort");
    }
    expect(await readFile(file, "utf8")).toBe(before);
  });

  test.each([
    { phase: "positional write", changed: true },
    { phase: "private preview", redactValue: true, dryRun: true, changed: true },
    { phase: "private write", redactValue: true, changed: true },
    { phase: "private no-op", redactValue: true, changed: false },
  ])("config set $phase warns about the env override clash", async ({ dryRun, redactValue, changed }) => {
    const file = join(root, "config.yml");
    const value = redactValue ? "31873" : "8080";
    const prefix = redactValue ? "# keep\n" : "defaultRenderer: plain\n";
    const before = redactValue ? `${prefix}router:\n  httpPort: 8080\n` : prefix;
    const after = `${prefix}router:\n  httpPort: ${value}\n`;
    await writeFile(file, changed ? before : after);
    const { result, warnings } = await run(
      {
        subcommand: "set",
        key: "router.httpPort",
        value,
        ...(redactValue && { redactValue }),
        ...(dryRun && { dryRun }),
      },
      { LANDO_ROUTER_HTTPS_PORT: value },
    );

    expect(Result.isSuccess(result)).toBe(true);
    if (Result.isSuccess(result)) {
      expect(result.success).toMatchObject({ changed, dryRun: dryRun ?? false });
      expect(result.success).not.toHaveProperty("value");
    }
    expect(await readFile(file, "utf8")).toBe(dryRun ? before : after);
    expect(warnings).toMatchObject([
      {
        code: "LANDO_CONFIG_OTHER_SOURCE_INVALID",
        remediation: expect.stringContaining("LANDO_ROUTER_HTTPS_PORT"),
        issues: [
          {
            path: ["router", "httpsPort"],
            source: { layer: "env", variable: "LANDO_ROUTER_HTTPS_PORT", path: ["router", "httpsPort"] },
          },
        ],
      },
    ]);
    const issue = warnings[0]?.issues?.[0];
    for (const key of ["router.httpPort", "router.httpsPort"]) {
      expect(issue?.message).toContain(key);
      expect(issue?.suggestion).toContain(key);
    }
    if (redactValue) expect(JSON.stringify(warnings)).not.toContain(value);
  });
});
