import { expect, test } from "bun:test";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

test.each([
  { output: "direct", stdout: "inert stdout\n", stderr: "inert stderr\n", stdoutToStderr: false },
  { output: "prompt", stdout: "", stderr: "inert stdout\ninert stderr\n", stdoutToStderr: true },
])("$output editor runner uses its configured output streams", async ({ stdout, stderr, stdoutToStderr }) => {
  const root = await mkdtemp(join(tmpdir(), "lando-editor-streams-"));
  try {
    const editor = join(root, "editor.ts");
    await writeFile(
      editor,
      'console.log("inert stdout"); console.error("inert stderr"); await Bun.write(process.argv[2], "edited");',
    );
    const runnerModule = new URL("../../../src/recipes/prompts/editor-command.ts", import.meta.url);
    const launcher = `
      import { createDefaultEditorRunner } from ${JSON.stringify(runnerModule.href)};
      const run = createDefaultEditorRunner({ tmpRoot: process.cwd(), stdoutToStderr: ${stdoutToStderr} });
      const answer = await run({ name: "notes", content: "seed", cwd: process.cwd() });
      if (answer.kind !== "edited" || answer.content !== "edited") process.exit(1);
    `;
    const proc = Bun.spawn([process.execPath, "-e", launcher], {
      cwd: root,
      env: {
        ...process.env,
        VISUAL: `"${process.execPath.replaceAll("\\", "/")}" "${editor.replaceAll("\\", "/")}"`,
      },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [code, out, err] = await Promise.all([
      proc.exited,
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ]);
    expect({ code, stdout: out, stderr: err }).toEqual({ code: 0, stdout, stderr });
    expect(await readdir(root)).toEqual(["editor.ts"]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
