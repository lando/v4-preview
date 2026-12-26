import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import * as ConfigLayer from "@lando/engine/services/config";
import { LandofileService } from "@lando/sdk/services";
import { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { Effect, Layer } from "effect";
import { appConfigMcpSpecs } from "../../src/cli/command-specs/app-config.ts";
import { testStateStoreLayer } from "../_support/landofile-layer.ts";
import { withCwd } from "../_support/temp-cwd.ts";
import { SOURCE_CLI_DEADLINE_MS, runSource, sourceCliTestTimeout } from "./subprocess-support.ts";

const cli = resolve(import.meta.dirname, "../../bin/lando.ts");
const canary = "view-wire-lower-canary=retained";
let root = "";
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "lando-views-wire-"));
  await writeFile(
    join(root, ".lando.base.yml"),
    `name: wire\nservices:\n  web:\n    environment: [PASSWORD=${canary}]\nx-directive: !override\n  TOKEN: ${canary}\n`,
  );
  await writeFile(
    join(root, ".lando.yml"),
    `services:\n  web:\n    environment:\n      PASSWORD: top-wire-canary\nx-echo: ${canary}\n`,
  );
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

test(
  "summarizes loaded root layers in precedence order without including fragments or payloads",
  async () => {
    await writeFile(join(root, ".lando.local.yml"), "includes: [./fragment.yml]\n");
    await writeFile(join(root, "fragment.yml"), "services:\n  worker:\n    image: alpine\n");
    for (const source of ["resolved", "merged", "raw"]) {
      const { stdout, stderr, exitCode } = await runSource({ root }, [
        "app:config",
        "--source",
        source,
        "--summary",
      ]);
      expect({ exitCode, stderr }).toEqual({ exitCode: 0, stderr: "" });
      const layers = "layers\t.lando.base.yml, .lando.yml, .lando.local.yml";
      const rows = source === "raw" ? [layers] : ["app\twire", "services\tweb, worker", layers];
      if (source === "resolved") rows.push("includes\t1");
      expect(stdout.trim()).toBe(rows.join("\n"));
    }
  },
  sourceCliTestTimeout(3),
);

test.each(["json", "yaml"])(
  "summary leaves resolved %s output byte-for-byte unchanged",
  async (format) => {
    const args = ["app:config", `--format=${format}`];
    const full = await runSource({ root }, args);
    const summary = await runSource({ root }, [...args, "--summary"]);
    expect(full.exitCode, full.stderr).toBe(0);
    expect(summary.exitCode, summary.stderr).toBe(0);
    expect(summary.stdout).toBe(full.stdout);
    expect(summary.stdout).not.toContain("layerFiles");
  },
  sourceCliTestTimeout(2),
);

test.each(["raw", "merged", "resolved"])(
  "redacts %s JSON and YAML before full or projected emission",
  async (source) => {
    for (const format of ["json", "yaml"]) {
      for (const projection of [[], ["--path", "x-echo"]]) {
        const {
          exitCode: code,
          stdout: output,
          stderr,
        } = await runSource(
          {
            root,
            env: {
              ...globalThis.process.env,
              LANDO_USER_CONF_ROOT: join(root, "conf"),
              LANDO_USER_DATA_ROOT: join(root, "data"),
              LANDO_USER_CACHE_ROOT: join(root, "cache"),
            },
            deadlineMs: SOURCE_CLI_DEADLINE_MS,
          },
          ["app:config", "--source", source, `--format=${format}`, ...projection],
        );
        expect({ code, stderr }).toEqual({ code: 0, stderr: "" });
        expect(output).not.toContain(canary);
        expect(output).not.toContain("top-wire-canary");
        expect(output).toContain("[redacted]");
        expect(output).not.toContain("redactionTokens");
        expect(output).not.toContain("layerFiles");
        if (format === "yaml")
          expect(output.startsWith("apiVersion:")).toBe(source !== "resolved" || projection.length > 0);
      }
    }
  },
  sourceCliTestTimeout(4),
);

test(
  "keeps the lines after a masked token in a task script",
  async () => {
    const cmd = "export API_TOKEN=abc123\nnpm run seed\necho done\n";
    await writeFile(
      join(root, ".lando.yml"),
      `services:\n  web:\n    type: node:22\ntooling:\n  seed:\n    service: web\n    cmd: |\n${cmd.replace(/^(?=.)/gmu, "      ")}`,
    );
    const { exitCode, stdout, stderr } = await runSource({ root }, ["app:config", "--format=json"]);
    expect({ exitCode, stderr }).toEqual({ exitCode: 0, stderr: "" });
    expect(JSON.parse(stdout).result.landofile.tooling.seed.cmd).toBe(
      "export API_TOKEN=[redacted]\nnpm run seed\necho done\n",
    );
  },
  sourceCliTestTimeout(1),
);

test.each(["app:config:view", "app:config:get"])(
  "executes %s with forwarded source/path while refusing write-subcommand injection",
  async (id) => {
    const spec = appConfigMcpSpecs.find((entry) => entry.id === id);
    if (spec === undefined) throw new Error("Missing read-only projection");
    const layer = Layer.merge(
      testStateStoreLayer,
      Layer.succeed(
        LandofileService,
        LandofileService.of({ discover: Effect.die("Raw MCP must not resolve.") }),
      ),
    );
    const result = await withCwd(root, () =>
      Effect.runPromise(
        spec
          .run({ args: { subcommand: "set" }, flags: { source: "raw", path: "x-echo" } })
          .pipe(
            Effect.provide(layer),
            Effect.provide(ConfigLayer.layer),
            Effect.provide(PrivateFileAccessService.layer),
          ),
      ),
    );
    expect(result).toMatchObject(
      id.endsWith(":get")
        ? {
            source: "raw",
            subcommand: "get",
            key: "x-echo",
            value: [{ layer: "base" }, { layer: "canonical", document: canary }],
          }
        : {
            source: "raw",
            path: "x-echo",
            layers: [{ layer: "base" }, { layer: "canonical", document: canary }],
          },
    );
  },
);

test("keeps deferred reference descriptors under secret-named environment keys", async () => {
  // Given: an environment map that names a secret reference and a free-text value.
  const root = await mkdtemp(join(tmpdir(), "lando-views-wire-refs-"));
  await writeFile(
    join(root, ".lando.yml"),
    `name: refs\nservices:\n  web:\n    type: "nginx:1.27"\n    environment:\n      DB_PASSWORD: '\${secret:DB_PASSWORD}'\n      API_TOKEN: hunter2\n      PLAIN: visible\n`,
  );
  try {
    for (const format of ["json", "yaml"]) {
      // When
      const spawned = Bun.spawn({
        cmd: [Bun.which("bun") ?? "bun", cli, "app:config", `--format=${format}`],
        cwd: root,
        env: {
          ...globalThis.process.env,
          LANDO_USER_CONF_ROOT: join(root, "conf"),
          LANDO_USER_DATA_ROOT: join(root, "data"),
          LANDO_USER_CACHE_ROOT: join(root, "cache"),
        },
        stdout: "pipe",
        stderr: "pipe",
      });
      const [code, output, stderr] = await Promise.all([
        spawned.exited,
        new Response(spawned.stdout).text(),
        new Response(spawned.stderr).text(),
      ]);
      // JSON wraps the view in the result envelope; YAML prints the document itself.
      const parsed = Bun.YAML.parse(output) as {
        ok?: boolean;
        result?: { landofile: { services: { web: { environment: Record<string, unknown> } } } };
        services?: { web: { environment: Record<string, unknown> } };
      };
      const environment =
        format === "json"
          ? parsed.result?.landofile.services.web.environment
          : parsed.services?.web.environment;
      // Then: the descriptor stays decodable, the plain literal names nothing, and free text masks.
      expect({ code, stderr, ok: format === "json" ? parsed.ok : true }).toEqual({
        code: 0,
        stderr: "",
        ok: true,
      });
      expect(environment).toEqual({
        DB_PASSWORD: { _tag: "SecretRef", reference: "DB_PASSWORD" },
        API_TOKEN: "[redacted]",
        PLAIN: "visible",
      });
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("resolved JSON exposes endpoint kind while raw keeps authored shorthand", async () => {
  await writeFile(
    join(root, ".lando.yml"),
    "name: wire\nservices:\n  web:\n    type: compose\n    image: nginx:alpine\n    endpoints: [http:80]\n",
  );
  const run = async (source: string, format: string, path?: string) => {
    const process = Bun.spawn({
      cmd: [
        Bun.which("bun") ?? "bun",
        cli,
        "app:config",
        "--source",
        source,
        `--format=${format}`,
        ...(path === undefined ? [] : ["--path", path]),
      ],
      cwd: root,
      env: {
        ...globalThis.process.env,
        LANDO_USER_CONF_ROOT: join(root, "conf"),
        LANDO_USER_DATA_ROOT: join(root, "data"),
        LANDO_USER_CACHE_ROOT: join(root, "cache"),
      },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [code, output, stderr] = await Promise.all([
      process.exited,
      new Response(process.stdout).text(),
      new Response(process.stderr).text(),
    ]);
    expect({ code, stderr }).toEqual({ code: 0, stderr: "" });
    return output;
  };

  const resolved = JSON.parse(await run("resolved", "json"));
  expect(JSON.stringify(resolved)).toContain('"kind":"internal"');
  expect(JSON.stringify(resolved)).not.toContain('"_tag"');
  const selected = JSON.parse(await run("resolved", "json", "services.web.endpoints[0].kind"));
  expect(selected.result?.value).toBe("internal");

  const raw = await run("raw", "yaml");
  expect(raw).toContain("http:80");
  expect(raw).not.toContain("kind: internal");
});
