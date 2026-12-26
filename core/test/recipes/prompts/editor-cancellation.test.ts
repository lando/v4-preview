import { expect, test } from "bun:test";
import { watch } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDefaultEditorRunner } from "../../../src/recipes/prompts/editor-command";

test.skipIf(process.platform === "win32").each([
  { behavior: "exits on TERM", termHandler: "process.exit(29);", exitCode: 29 },
  { behavior: "ignores TERM", termHandler: "", exitCode: 137 },
])("cancelling reaps an editor that $behavior and removes its buffer", async ({ termHandler, exitCode }) => {
  const root = await mkdtemp(join(tmpdir(), "lando-editor-cancel-test-"));
  try {
    const bufferRoot = join(root, "buffers");
    const script = join(root, "editor.ts");
    await mkdir(bufferRoot);
    await writeFile(
      script,
      `
      import { renameSync, writeFileSync } from "node:fs";
      process.on("SIGTERM", () => {
        writeFileSync("terminated", "TERM");
        ${termHandler}
      });
      writeFileSync("starting", String(process.pid));
      renameSync("starting", "ready");
      setTimeout(() => process.exit(99), 4000);
    `,
    );
    const ready = Promise.withResolvers<void>();
    const watcher = watch(root, (_, filename) => {
      if (filename === "ready") ready.resolve();
    }).once("error", ready.reject);
    const controller = new AbortController();
    const run = createDefaultEditorRunner({
      env: { VISUAL: `"${process.execPath}" "${script}"` },
      tmpRoot: bufferRoot,
    });
    const pending = run({ name: "notes", content: "seed", cwd: root, signal: controller.signal });
    try {
      const started = await Promise.race([ready.promise.then(() => true), pending.then(() => false)]);
      expect(started).toBe(true);
      const pid = Number(await readFile(join(root, "ready"), "utf8"));
      controller.abort();
      expect(await pending).toMatchObject({ kind: "failed", exitCode });
      expect(await readFile(join(root, "terminated"), "utf8")).toBe("TERM");
      expect(() => process.kill(pid, 0)).toThrow(expect.objectContaining({ code: "ESRCH" }));
      expect(await readdir(bufferRoot)).toEqual([]);
    } finally {
      watcher.close();
      controller.abort();
      await pending;
    }
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});
