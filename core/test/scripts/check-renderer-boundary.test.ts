import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";

import { rendererRule } from "../../../scripts/boundary/rules/renderer.ts";
import { checkRendererBoundary } from "../../../scripts/check-renderer-boundary.ts";

const makeFixtureRoot = async (): Promise<string> => mkdtemp(join(tmpdir(), "lando-renderer-boundary-"));

const write = async (root: string, path: string, content: string): Promise<void> => {
  await mkdir(dirname(join(root, path)), { recursive: true });
  await writeFile(join(root, path), content, "utf8");
};

describe("renderer boundary lint gate", () => {
  test("keeps the public gate messages stable", () => {
    expect(rendererRule.passMessage).toBe("Renderer boundary check passed.");
    expect(rendererRule.failureHeadline).toBe(
      "Renderer boundary check failed. Direct console/process writes must route through the Renderer boundary.",
    );
  });

  test("passes when direct writes are confined to the renderer owner", async () => {
    const root = await makeFixtureRoot();
    try {
      await write(
        root,
        "core/src/cli/pre-renderer.ts",
        "export const paint = (stream) => stream.write('x');\n",
      );
      await write(root, "renderer/src/io.ts", "process.stdout.write('banner');\n");
      await write(root, "core/src/cli/commands/ok.ts", "export const ok = true;\n");

      expect(await checkRendererBoundary({ root })).toEqual({ ok: true, offenders: [] });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("reports source direct writes outside carve-outs", async () => {
    const root = await makeFixtureRoot();
    try {
      await write(root, "core/src/recipes/bad.ts", "export const bad = () => console.error('bad');\n");
      await write(root, "core/src/recipes/table.ts", "export const table = () => console.table([]);\n");
      await write(root, "plugins/example/src/bad.ts", "process.stderr.write('bad');\n");

      const result = await checkRendererBoundary({ root });

      expect(result.ok).toBe(false);
      expect(
        result.offenders.map(
          (offender) => `${relative(root, offender.file)}:${offender.line}:${offender.match}`,
        ),
      ).toEqual([
        "core/src/recipes/bad.ts:1:console.error",
        "core/src/recipes/table.ts:1:console.table",
        "plugins/example/src/bad.ts:1:process.stderr.write",
      ]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("scans former carve-outs whose output now routes through injected streams", async () => {
    const root = await makeFixtureRoot();
    try {
      await write(root, "core/src/cli/pre-renderer.ts", "console.log('fallback');\n");
      await write(
        root,
        "core/src/interaction/service.ts",
        "console.warn('fallback');\nprocess.stdout.write('prompt');\n",
      );
      await write(root, "core/src/cli/commands/ok.ts", "export const ok = true;\n");

      const result = await checkRendererBoundary({ root });

      expect(result.ok).toBe(false);
      expect(
        result.offenders.map(
          (offender) => `${relative(root, offender.file).replaceAll("\\", "/")}:${offender.match}`,
        ),
      ).toEqual([
        "core/src/cli/pre-renderer.ts:console.log",
        "core/src/interaction/service.ts:console.warn",
        "core/src/interaction/service.ts:process.stdout.write",
      ]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("ignores test files and non-write stream property access", async () => {
    const root = await makeFixtureRoot();
    try {
      await write(root, "core/src/recipes/allowed.test.ts", "console.log('test only');\n");
      await write(
        root,
        "core/src/recipes/reference.ts",
        "export const stream = process.stdout;\nexport const tty = process.stdout.isTTY;\n",
      );
      await write(root, "core/src/recipes/ok.ts", "export const ok = true;\n");

      expect(await checkRendererBoundary({ root })).toEqual({ ok: true, offenders: [] });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("reports aliased and reassigned write access", async () => {
    const root = await makeFixtureRoot();
    try {
      await write(root, "core/src/cli/alias.ts", "export const write = process.stdout.write;\n");
      await write(root, "core/src/cli/reassign.ts", "process.stderr.write = () => true;\n");
      await write(root, "core/bin/lando.ts", "console.log('cold path');\n");

      const result = await checkRendererBoundary({ root });

      expect(result.ok).toBe(false);
      expect(
        result.offenders.map(
          (offender) => `${relative(root, offender.file).replaceAll("\\", "/")}:${offender.match}`,
        ),
      ).toEqual([
        "core/bin/lando.ts:console.log",
        "core/src/cli/alias.ts:process.stdout.write",
        "core/src/cli/reassign.ts:process.stderr.write",
      ]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("reports process.stdout.write and nested console calls by line", async () => {
    const root = await makeFixtureRoot();
    try {
      await write(root, "core/src/cli/commands/out.ts", "process.stdout.write('x');\n");
      await write(
        root,
        "plugins/example/src/nested.ts",
        "export const run = () => {\n  console.info('a');\n  console.debug('b');\n};\n",
      );

      const result = await checkRendererBoundary({ root });

      expect(result.ok).toBe(false);
      expect(
        result.offenders.map(
          (offender) => `${relative(root, offender.file)}:${offender.line}:${offender.match}`,
        ),
      ).toEqual([
        "core/src/cli/commands/out.ts:1:process.stdout.write",
        "plugins/example/src/nested.ts:2:console.info",
        "plugins/example/src/nested.ts:3:console.debug",
      ]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("covers private primitive packages in the shipped-source scope", async () => {
    const root = await makeFixtureRoot();
    try {
      await write(root, "paths/src/leak.ts", "console.log('x');\n");
      await write(root, "state-store/src/leak.ts", "console.log('x');\n");

      const result = await checkRendererBoundary({ root });

      expect(result.ok).toBe(false);
      expect(
        result.offenders.map(
          (offender) => `${relative(root, offender.file).replaceAll("\\", "/")}:${offender.match}`,
        ),
      ).toEqual(["paths/src/leak.ts:console.log", "state-store/src/leak.ts:console.log"]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("rejects direct @lando/renderer/ui imports in CLI command modules and specs", async () => {
    const root = await makeFixtureRoot();
    try {
      await write(
        root,
        "core/src/cli/commands/direct.ts",
        'import { formatRailDocument } from "@lando/renderer/ui";\nexport const f = formatRailDocument;\n',
      );
      await write(
        root,
        "core/src/cli/command-specs/direct-spec.ts",
        'import { formatPlainDocument } from "@lando/renderer/ui";\nexport const g = formatPlainDocument;\n',
      );
      await write(
        root,
        "core/src/cli/commands/direct-root.ts",
        'import { formatRailDocument } from "@lando/renderer";\nexport const h = formatRailDocument;\n',
      );
      await write(
        root,
        "core/src/cli/renderer-terminal-plan.ts",
        'import { formatRailDocument } from "@lando/renderer/ui";\nexport const ok = formatRailDocument;\n',
      );

      const result = await checkRendererBoundary({ root });

      expect(result.ok).toBe(false);
      expect(
        result.offenders.map(
          (offender) =>
            `${relative(root, offender.file).replaceAll("\\", "/")}:${offender.line}:${offender.match}`,
        ),
      ).toEqual([
        "core/src/cli/command-specs/direct-spec.ts:1:direct @lando/renderer/ui import (use @lando/sdk/ui + renderer-boundary)",
        "core/src/cli/commands/direct-root.ts:1:direct @lando/renderer import (use @lando/sdk/ui + renderer-boundary)",
        "core/src/cli/commands/direct.ts:1:direct @lando/renderer/ui import (use @lando/sdk/ui + renderer-boundary)",
      ]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
