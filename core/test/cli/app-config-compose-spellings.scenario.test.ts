import { describe, expect, test } from "bun:test";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type RunResult, runSource } from "./subprocess-support.ts";

const withTempCwd = async <T>(run: (dir: string) => Promise<T>): Promise<T> => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "lando-app-config-compose-")));
  try {
    return await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
};

const runCli = (args: ReadonlyArray<string>, cwd: string): Promise<RunResult> =>
  runSource({ root: cwd }, args);

const parseEnvelope = <A>(stdout: string): A => {
  const envelope = JSON.parse(stdout) as { readonly ok?: boolean; readonly result?: unknown };
  expect(envelope.ok).toBe(true);
  return envelope.result as A;
};

const landofile = [
  "name: compose-spellings",
  "runtime: 4",
  "services:",
  "  web:",
  "    type: node:lts",
  "    working_dir: /app",
  "    depends_on:",
  "      database:",
  "        condition: service_healthy",
  "        restart: true",
  "    ports:",
  "      - target: 8080",
  "        published: '18080'",
  "        host_ip: 127.0.0.1",
  "    environment:",
  "      - NODE_ENV=development",
  "    labels:",
  "      - com.example.tier=web",
  "  database:",
  "    type: postgres",
  "",
].join("\n");

const resolvedWeb = {
  working_dir: "/app",
  environment: { NODE_ENV: "development" },
  labels: { "com.example.tier": "web" },
  depends_on: { database: { condition: "service_healthy", restart: true } },
  ports: [{ target: 8080, published: 18080, host_ip: "127.0.0.1", protocol: "tcp" }],
};

describe("lando config renders post-normalization Compose spellings", () => {
  test("config get services.web returns canonical resolved values", async () => {
    await withTempCwd(async (dir) => {
      await writeFile(join(dir, ".lando.yml"), landofile);
      const result = await runCli(["app", "config", "get", "services.web", "--format", "json"], dir);
      expect(result.exitCode).toBe(0);
      const value = parseEnvelope<{ readonly value?: unknown }>(result.stdout).value as Record<
        string,
        unknown
      >;
      expect(value.working_dir).toBe(resolvedWeb.working_dir);
      expect(value.environment).toEqual(resolvedWeb.environment);
      expect(value.labels).toEqual(resolvedWeb.labels);
      expect(value.depends_on).toEqual(resolvedWeb.depends_on);
      expect(value.ports).toEqual(resolvedWeb.ports);
      expect(value).not.toHaveProperty("workingDirectory");
      expect(value).not.toHaveProperty("dependsOn");
    });
  });

  test("config view renders the resolved Landofile without error", async () => {
    await withTempCwd(async (dir) => {
      await writeFile(join(dir, ".lando.yml"), landofile);
      const result = await runCli(["app", "config", "--format", "json"], dir);
      expect(result.exitCode).toBe(0);
      const resolved = parseEnvelope<{ readonly app?: string }>(result.stdout);
      expect(resolved.app).toBe("compose-spellings");
    });
  });

  test("config view --format yaml renders post-normalization values", async () => {
    await withTempCwd(async (dir) => {
      await writeFile(join(dir, ".lando.yml"), landofile);
      const result = await runCli(["app", "config", "view", "--format", "yaml"], dir);
      expect(result.exitCode).toBe(0);
      expect(Bun.YAML.parse(result.stdout)).toMatchObject({ services: { web: resolvedWeb } });
      expect(result.stdout).not.toContain("workingDirectory:");
      expect(result.stdout).not.toContain("dependsOn:");
      expect(result.stdout).not.toContain("- NODE_ENV=development");
      expect(result.stdout).not.toContain("source: resolved");
      expect(result.stdout.startsWith("app:")).toBe(false);
    });
  });

  test("bare config --format yaml renders the resolved Landofile", async () => {
    await withTempCwd(async (dir) => {
      await writeFile(join(dir, ".lando.yml"), landofile);
      const result = await runCli(["app", "config", "--format", "yaml"], dir);
      expect(result.exitCode).toBe(0);
      expect(Bun.YAML.parse(result.stdout)).toMatchObject({ services: { web: resolvedWeb } });
      expect(result.stdout).not.toContain("workingDirectory:");
      expect(result.stdout).not.toContain("dependsOn:");
      expect(result.stdout).not.toContain("- NODE_ENV=development");
      expect(result.stdout).not.toContain("source: resolved");
      expect(result.stdout.startsWith("app:")).toBe(false);
      expect(result.stdout).not.toContain("services\t");
    });
  });

  test("config help documents yaml output", async () => {
    await withTempCwd(async (dir) => {
      await writeFile(join(dir, ".lando.yml"), landofile);
      const result = await runCli(["app", "config", "--help"], dir);
      expect(result.stdout).toContain("yaml");
      expect(result.stdout).toContain("Global flags");
    });
  });

  test("bare config still renders the table by default", async () => {
    await withTempCwd(async (dir) => {
      await writeFile(join(dir, ".lando.yml"), landofile);
      const result = await runCli(["app", "config"], dir);
      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain("app\tcompose-spellings");
      expect(result.stdout).toMatch(/^services\t.+/m);
    });
  });
});
