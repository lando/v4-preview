import { expect, test } from "bun:test";
import { basename, join } from "node:path";
import { ConfigLintResult } from "@lando/sdk/schema";
import { Schema } from "effect";
import { AppConfigTranslateResultSchema } from "../../src/cli/commands/app-config-translate-output.ts";
import { lastEnvelope, makeFixture, runSource, sourceCliTestTimeout } from "./subprocess-support.ts";

const MAIN = ".lando.yml";
const LOCAL = ".lando.local.yml";
const NATIVE = "name: dialect-trials\nlando: ^4\n";
const TRANSLATE = ["app:config:translate", "--from", "lando3"] as const;

type Fixture = Parameters<typeof runSource>[0];

const withFiles = async (
  files: Readonly<Record<string, string>>,
  body: (fixture: Fixture) => Promise<void>,
) => {
  const fixture = await makeFixture("dialect-trials");
  try {
    for (const [name, content] of Object.entries(files)) await Bun.write(join(fixture.root, name), content);
    await body(fixture);
  } finally {
    await fixture.cleanup();
  }
};

const translate = async (fixture: Fixture, ...args: readonly string[]) => {
  const result = await runSource(fixture, [...TRANSLATE, ...args, "--format=json"]);
  expect(result.exitCode, result.stdout).toBe(0);
  return Schema.decodeUnknownSync(AppConfigTranslateResultSchema)(lastEnvelope(result.stdout).result);
};

const lint = async (fixture: Fixture) => {
  const result = await runSource(fixture, ["app:config:lint", "--format=json"]);
  return Schema.decodeUnknownSync(ConfigLintResult)(lastEnvelope(result.stdout).result);
};

test(
  "a file valid in both versions stays when a higher file makes the app pass lint",
  async () => {
    const local = "# Keep these bytes\nservices:\n  job:\n    type: node:22.9\n";
    await withFiles(
      { [MAIN]: NATIVE, [LOCAL]: local, ".lando.user.yml": "services: {job: {type: node:22}}\n" },
      async (fixture) => {
        expect((await lint(fixture)).valid).toBe(true);
        const result = await translate(fixture, "--write");
        expect(result).toMatchObject({ mode: "write", written: [], backups: [] });
        expect(await Bun.file(join(fixture.root, LOCAL)).text()).toBe(local);
      },
    );
  },
  sourceCliTestTimeout(2),
);

test(
  "a file valid in both versions that conversion refuses stays, without the command that would fail",
  async () => {
    const local = "services: {job: {type: unknown-job}}\n";
    await withFiles({ [MAIN]: NATIVE, [LOCAL]: local }, async (fixture) => {
      const result = await translate(fixture);
      if (result.mode !== "preview") throw new Error("Expected a preview.");
      const advice = result.diagnostics.map(({ message, remediation }) => `${message} ${remediation ?? ""}`);
      expect(advice.join("\n")).not.toContain(`--file ${LOCAL}`);
      expect(result.diagnostics).toContainEqual(
        expect.objectContaining({
          kind: "needs-review",
          sourceId: LOCAL,
          keyPath: ["services", "job", "type"],
        }),
      );
      expect(advice.join("\n")).toContain("unknown-job");
      expect(result.targets).toEqual([]);
      expect(await Bun.file(join(fixture.root, LOCAL)).text()).toBe(local);
    });
  },
  sourceCliTestTimeout(1),
);

test(
  "--file reports the lint error of a file nobody named, and the command that fixes it",
  async () => {
    const local = "tooling:\n  reload:\n    service: appserver_nginx\n    cmd: nginx -s reload\n";
    await withFiles(
      {
        ".lando.dist.yml": NATIVE,
        [MAIN]: "name: dialect-trials\nrecipe: drupal11\nconfig: {via: nginx, php: '8.3'}\n",
        [LOCAL]: local,
      },
      async (fixture) => {
        const preview = await translate(fixture, "--file", MAIN);
        const written = await translate(fixture, "--file", MAIN, "--write");
        if (preview.mode !== "preview" || written.mode !== "write") throw new Error("Expected conversion.");
        expect(written.diagnostics).toEqual(preview.diagnostics);
        expect(written.written).toEqual([join(fixture.root, MAIN)]);
        expect(await Bun.file(join(fixture.root, LOCAL)).text()).toBe(local);
        const notes = written.diagnostics.filter(
          ({ kind, sourceId }) => kind === "needs-review" && sourceId === LOCAL,
        );
        expect(notes).toHaveLength(1);
        expect(notes[0]?.keyPath).toEqual(["tooling", "reload", "service"]);
        expect(notes[0]?.remediation).toContain("lando app:config:lint");
        expect(notes[0]?.remediation).toContain("lando app:config:translate --from lando3 --write");
        await translate(fixture, "--write");
        expect((await lint(fixture)).valid).toBe(true);
      },
    );
  },
  sourceCliTestTimeout(4),
);

test(
  "lint errors in a kept file are counted in one note and do not stop the conversion",
  async () => {
    const local =
      "lando: ^4\nservices:\n  appserver:\n    environment:\n      FIRST: '{{ env.LANDO_TRANSLATE_TEST_MISSING_FIRST }}'\n      SECOND: '{{ env.LANDO_TRANSLATE_TEST_MISSING_SECOND }}'\n";
    await withFiles({ [MAIN]: "name: dialect-trials\nrecipe: lamp\n", [LOCAL]: local }, async (source) => {
      const fixture = {
        ...source,
        env: {
          ...source.env,
          LANDO_TRANSLATE_TEST_MISSING_FIRST: undefined,
          LANDO_TRANSLATE_TEST_MISSING_SECOND: undefined,
        },
      };
      const preview = await translate(fixture);
      const written = await translate(fixture, "--write");
      if (preview.mode !== "preview" || written.mode !== "write") throw new Error("Expected conversion.");
      expect(written.written).toEqual([join(fixture.root, MAIN)]);
      expect(await Bun.file(join(fixture.root, LOCAL)).text()).toBe(local);
      expect(written.diagnostics).toEqual(preview.diagnostics);
      const notes = written.diagnostics.filter(
        ({ sourceId, kind }) => sourceId === LOCAL && kind === "needs-review",
      );
      const [first, ...remaining] = (await lint(fixture)).violations.filter(
        ({ severity }) => severity === "error",
      );
      if (first === undefined) throw new Error("Expected a missing environment violation.");
      expect(remaining).toHaveLength(1);
      expect(notes).toHaveLength(1);
      expect(notes[0]?.keyPath).toEqual(["services", "appserver", "environment", "FIRST"]);
      expect(notes[0]?.message).toContain(first.message);
      expect(notes[0]?.message).toContain("1 more");
      expect(notes[0]?.remediation).toContain("lando app:config:lint");
    });
  },
  sourceCliTestTimeout(3),
);

test(
  "the commands a preview gives for a file valid in both versions work in the order shown",
  async () => {
    await withFiles(
      {
        ".lando.base.yml": "lando: ^4\nservices: {one: {type: node:22}}\n",
        [MAIN]: "name: dialect-trials\nservices: {one: {overrides: {environment: {B: b}}}}\n",
        [LOCAL]: "services: {one: {environment: {C: c}}}\n",
      },
      async (fixture) => {
        const result = await translate(fixture);
        if (result.mode !== "preview") throw new Error("Expected a preview.");
        const commands = result.diagnostics
          .filter(({ sourceId }) => sourceId === LOCAL)
          .flatMap(({ message, remediation }) =>
            Array.from(
              `${message} ${remediation ?? ""}`.matchAll(
                /lando app:config:translate --from lando3((?: --file \S+)* --write)/gu,
              ),
              ([, args]) => args?.trim().split(" ") ?? [],
            ),
          );
        for (const args of commands) await translate(fixture, ...args);
        expect(await Bun.file(join(fixture.root, LOCAL)).text()).not.toBe(
          "services: {one: {environment: {C: c}}}\n",
        );
      },
    );
  },
  sourceCliTestTimeout(3),
);

test(
  "a plain run converts every file that lint needs converted, and only those",
  async () => {
    const reload = "tooling:\n  reload:\n    service: appserver_nginx\n    cmd: nginx -s reload\n";
    const status = "tooling:\n  status:\n    service: appserver_nginx\n    cmd: nginx -t\n";
    const node = "services:\n  extra:\n    type: node:22\n";
    await withFiles(
      {
        [MAIN]: "name: dialect-trials\nrecipe: drupal11\nconfig: {via: nginx, php: '8.3'}\n",
        ".lando.base.yml": NATIVE,
        ".lando.upstream.yml": node,
        [LOCAL]: reload,
        ".lando.user.yml": status,
      },
      async (fixture) => {
        const result = await translate(fixture, "--write");
        if (result.mode !== "write") throw new Error("Expected a write.");
        expect(result.written.map((path) => basename(path)).toSorted()).toEqual([
          LOCAL,
          ".lando.user.yml",
          MAIN,
        ]);
        expect(await Bun.file(join(fixture.root, ".lando.upstream.yml")).text()).toBe(node);
        expect((await lint(fixture)).valid).toBe(true);
      },
    );
  },
  sourceCliTestTimeout(2),
);
