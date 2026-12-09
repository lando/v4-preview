import { expect, test } from "bun:test";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { makeFixture, runSource, sourceCliTestTimeout } from "./subprocess-support.ts";

test.each([
  { argv: [] },
  { argv: ["help"] },
  { argv: ["help", "--all"] },
  { argv: ["help", "--format=json"] },
])(
  "help shows invalid Landofile diagnostics for $argv",
  async ({ argv }: { readonly argv: readonly string[] }) => {
    const fixture = await makeFixture("invalid-help");
    try {
      await writeFile(
        join(fixture.root, ".lando.yml"),
        "name: native-help\nservices:\n  web:\n    init: maybe\n",
      );
      const result = await runSource(fixture, argv);
      expect(result.exitCode, result.stderr).toBe(0);
      if (argv.includes("--format=json")) {
        expect(JSON.parse(result.stdout).result.toolingMetadata).toMatchObject({
          reason: "rebuild-failed",
          error: {
            issues: [{ path: ["services", "web", "init"], message: expect.stringContaining("true, false") }],
          },
        });
      } else {
        expect(result.stdout).toMatch(/services\.web\.init:.*true, false/i);
      }
    } finally {
      await fixture.cleanup();
    }
  },
  sourceCliTestTimeout(1),
);
