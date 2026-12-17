import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { sha256Hex } from "@lando/sdk/digest";
import * as Schema from "effect/Schema";

import { ensureCompiledCli } from "../_support/compiled-cli.ts";
import { runCaptured } from "../build/fixtures/host-execution-process.ts";

const coreRoot = resolve(import.meta.dirname, "../..");

const scaffoldResult = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      ok: Schema.Literal(true),
      result: Schema.Struct({
        files: Schema.Array(Schema.Struct({ path: Schema.String, digest: Schema.String })),
      }),
    }),
  ),
);

let root: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "lando-plugin-template-compiled-"));
});

afterEach(async () => {
  if (root !== undefined) await rm(root, { recursive: true, force: true });
});

describe.skipIf(process.platform !== "linux" || process.arch !== "x64")(
  "compiled plugin template parity",
  () => {
    test("writes the same project bytes as the source CLI, including the conventional build-info path", async () => {
      const compiledCli = await ensureCompiledCli();
      const envFor = (label: string): Record<string, string | undefined> => ({
        ...Object.fromEntries(
          Object.entries(process.env).filter(
            ([key, value]) => value !== undefined && !/^(LANDO_|BUN_|PWD$)/i.test(key),
          ),
        ),
        LANDO_USER_CONF_ROOT: join(root, `${label}-conf`),
        LANDO_USER_CACHE_ROOT: join(root, `${label}-cache`),
        LANDO_USER_DATA_ROOT: join(root, `${label}-data`),
        LANDO_SYSTEM_PLUGIN_ROOT: join(root, `${label}-system`),
      });
      const scaffold = async (label: string, cli: ReadonlyArray<string>) => {
        const cwd = join(root, label);
        await mkdir(cwd, { recursive: true });
        const run = await runCaptured(
          [
            ...cli,
            "create",
            "plugin",
            "plugin",
            "--package",
            "@acme/lando-plugin-parity",
            "--variant",
            "bare",
            "--cspace",
            "acme",
            "--description",
            "Parity plugin",
            "--no-interactive",
            "--format=json",
          ],
          cwd,
          envFor(label),
        );
        expect(run.exitCode, run.stderr + run.stdout).toBe(0);
        return { root: join(cwd, "plugin"), files: scaffoldResult(run.stdout).result.files };
      };

      const sourceProject = await scaffold("source", [process.execPath, resolve(coreRoot, "bin/lando.ts")]);
      const compiledProject = await scaffold("compiled", [compiledCli]);

      expect(sourceProject.files.map(({ path }) => path)).toContain("package.json");
      expect(sourceProject.files.map(({ path }) => path)).toContain("tsconfig.json");
      expect(compiledProject.files).toEqual(sourceProject.files);
      for (const { path, digest } of sourceProject.files) {
        const sourceBytes = await readFile(join(sourceProject.root, path));
        const compiledBytes = await readFile(join(compiledProject.root, path));
        expect(compiledBytes).toEqual(sourceBytes);
        expect(sha256Hex(compiledBytes)).toBe(digest);
      }

      const tsconfig = JSON.parse(await readFile(join(compiledProject.root, "tsconfig.json"), "utf8")) as {
        compilerOptions?: { tsBuildInfoFile?: string };
      };
      expect(tsconfig.compilerOptions?.tsBuildInfoFile).toBe("./.tsbuildinfo");
      const manifest = JSON.parse(await readFile(join(compiledProject.root, "package.json"), "utf8")) as {
        files?: ReadonlyArray<string>;
        scripts?: Record<string, string>;
      };
      expect(manifest.scripts?.clean).toBe("rm -rf dist .tsbuildinfo");
      expect(manifest.files).toContain("!./dist/**/*.tsbuildinfo");
    }, 180_000);
  },
);
