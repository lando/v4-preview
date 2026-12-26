import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { uninstall } from "@lando/engine/operations/uninstall";
import { displayWidth, stripAnsi } from "@lando/renderer/console-layout";
import { createBufferedRendererIO } from "@lando/renderer/io";
import { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { renderUninstallResult } from "../../src/cli/commands/uninstall.ts";
import { runWithRendererHandling } from "../../src/cli/renderer-boundary.ts";

const isolatedOptions = (root: string) => ({
  userDataRoot: join(root, "data"),
  userCacheRoot: join(root, "cache"),
  shellProfilePath: join(root, ".profile"),
});

beforeEach(() => {
  process.exitCode = undefined;
});

afterEach(() => {
  process.exitCode = undefined;
});

describe("uninstall output flows through the renderer seam", () => {
  test("a dry-run plan is written to the renderer stdout channel, never console", async () => {
    const root = mkdtempSync(join(tmpdir(), "lando-uninstall-renderer-"));
    try {
      const io = createBufferedRendererIO();
      await runWithRendererHandling(uninstall({ dryRun: true, ...isolatedOptions(root) }), {
        runtime: PrivateFileAccessService.layer,
        rendererMode: "lando",
        io,
        render: renderUninstallResult,
        formatError: () => "unexpected uninstall failure",
      });

      expect(io.stdout()).toContain("uninstall plan (dry-run)");
      expect(io.stdout()).toContain("No changes were made.");
      expect(io.stderr()).toBe("");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("a refusal plan routes its result to stdout and sets exit code 1 via the seam", async () => {
    const root = mkdtempSync(join(tmpdir(), "lando-uninstall-renderer-"));
    try {
      const io = createBufferedRendererIO();
      let exitCode: number | undefined;
      await runWithRendererHandling(uninstall(isolatedOptions(root)), {
        runtime: PrivateFileAccessService.layer,
        rendererMode: "lando",
        io,
        render: (result, ctx) =>
          renderUninstallResult(result, ctx, (code) => {
            exitCode = code;
          }),
        formatError: () => "unexpected uninstall failure",
      });

      expect(io.stdout()).toContain("uninstall refused");
      expect(io.stderr()).toBe("");
      expect(exitCode).toBe(1);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("lando TTY mode renders a grouped spaceship-console summary", async () => {
    const root = mkdtempSync(join(tmpdir(), "lando-uninstall-renderer-"));
    try {
      const io = createBufferedRendererIO({
        isTTY: true,
        terminalColumns: 80,
        stdoutIsTTY: true,
        stdoutColumns: 80,
      });
      await runWithRendererHandling(uninstall({ dryRun: true, ...isolatedOptions(root) }), {
        runtime: PrivateFileAccessService.layer,
        rendererMode: "lando",
        io,
        render: renderUninstallResult,
        formatError: () => "unexpected uninstall failure",
      });

      const out = io.stdout();
      const plain = stripAnsi(out);
      expect(plain).toContain("╭─ Uninstall plan");
      expect(plain).toContain("dry-run");
      expect(plain).toContain("– ");
      expect(plain).toContain("├─ Next");
      for (const line of plain.split("\n").filter((l) => l.length > 0)) {
        expect(displayWidth(line)).toBeLessThanOrEqual(80);
        expect(line).not.toMatch(/[╮╯┤]/u);
      }
      expect(io.stderr()).toBe("");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("non-TTY lando mode stays undecorated", async () => {
    const root = mkdtempSync(join(tmpdir(), "lando-uninstall-renderer-"));
    try {
      const io = createBufferedRendererIO({ isTTY: false, terminalColumns: 80 });
      await runWithRendererHandling(uninstall({ dryRun: true, ...isolatedOptions(root) }), {
        runtime: PrivateFileAccessService.layer,
        rendererMode: "lando",
        io,
        render: renderUninstallResult,
        formatError: () => "unexpected uninstall failure",
      });

      expect(io.stdout()).toContain("uninstall plan (dry-run)");
      expect(stripAnsi(io.stdout())).not.toContain("╭─");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
