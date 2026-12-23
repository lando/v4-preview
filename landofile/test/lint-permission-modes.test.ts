import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { lintLandofile } from "../src/lint.ts";
import { makeTestLandofilePorts, makeTestLandofileStateStore } from "./support.ts";
import { approvedTypeScriptFixture } from "./typescript-approval-fixture.ts";

test("lint describes the actual mode and suggests an octal literal for an approved TypeScript Landofile", async () => {
  const root = await mkdtemp(join(tmpdir(), "lint-mode-"));
  try {
    await writeFile(
      join(root, ".lando.ts"),
      `export default {
  name: "typed-mode",
  configs: { ini: { file: "./.lando.ts" } },
  services: { web: { type: "compose", image: "alpine", configs: [{ source: "ini", mode: 440 }] } }
};`,
    );
    const result = await Effect.runPromise(
      lintLandofile(
        { cwd: root },
        {
          ports: makeTestLandofilePorts(root),
          stateStore: makeTestLandofileStateStore(),
          templates: { modules: [] },
        },
      ).pipe(Effect.provide(approvedTypeScriptFixture(root))),
    );

    expect(result.violations).toEqual([
      expect.objectContaining({
        path: ["services", "web", "configs", 0, "mode"],
        severity: "warning",
        message: expect.stringContaining("0670"),
        suggestion: expect.stringContaining("`0o440`"),
      }),
    ]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a stray template key does not hide a decimal mode behind an unrelated octal", async () => {
  const root = await mkdtemp(join(tmpdir(), "lint-mode-"));
  try {
    await writeFile(
      join(root, ".lando.yml"),
      `name: stray-template
template: note
configs:
  ini:
    file: ./.lando.yml
services:
  web:
    type: compose
    image: alpine
    environment:
      PIN: 0670
    configs:
      - source: ini
        mode: 440
`,
    );
    const result = await Effect.runPromise(
      lintLandofile(
        { cwd: root },
        {
          ports: makeTestLandofilePorts(root),
          stateStore: makeTestLandofileStateStore(),
          templates: { modules: [] },
        },
      ).pipe(Effect.provide(approvedTypeScriptFixture(root))),
    );

    expect(result.violations).toContainEqual(
      expect.objectContaining({
        path: ["services", "web", "configs", 0, "mode"],
        severity: "warning",
        line: 14,
      }),
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
