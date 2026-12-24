import { expect } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, readdir, realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { ScenarioContext } from "@lando/core/testing";
import { makeLandoPaths, privateMountsOwnerDir } from "@lando/paths";
import { appIdentityKey } from "@lando/sdk/schema";
import { Effect } from "effect";
import type { GuideCase } from "../../../scripts/guides/guide-case.ts";

const runChecked = Effect.fnUntraced(function* (
  context: ScenarioContext,
  command: string | readonly string[],
  options?: Parameters<ScenarioContext["runCli"]>[1],
) {
  const run = yield* context.runCli(command, options);
  expect(run.exitCode, `${run.command.join(" ")}\n${run.stderr}${run.stdout.slice(0, 2400)}`).toBe(0);
  return run.stdout;
});

const listFiles = async (dir: string): Promise<string[]> => {
  if (!existsSync(dir)) return [];
  const entries = await readdir(dir, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) files.push(...(await listFiles(full)));
    else files.push(full);
  }
  return files;
};

export const cases: readonly GuideCase[] = [
  {
    id: "ambiguous-decimal-modes",
    reason: "Lint flags likely octal typos without flagging valid octal or decimal literals.",
    tags: ["compose"],
    layer: "scenario",
    run: (context) =>
      Effect.gen(function* () {
        yield* Effect.promise(() =>
          Bun.write(
            join(context.testDir, ".lando.yml"),
            `name: decimal-modes
x-mode: &decimal 440
x-grant: &grant
  mode: 644
x-octal: &octal
  mode: 0670
configs:
  ini:
    file: ./.lando.yml
secrets:
  key:
    file: ./.lando.yml
services:
  web:
    type: compose
    image: alpine
    configs:
      - source: ini
        mode: *decimal
      - source: ini
        target: /decimal
        mode: 292
      - source: ini
        target: /octal
        mode: 0400
      - source: ini
        target: /octal-0670
        mode: 0670
      - source: ini
        target: /merged-octal
        <<: *octal
      - source: ini
        target: /decimal-over-merged-octal
        <<: [*grant, *octal]
        mode: 440
    environment:
      PIN: 0670
    secrets:
      - source: key
        <<: *grant
    volumes:
      - type: tmpfs
        target: /scratch
        tmpfs:
          mode: 755
variants:
  - when: false
    config:
      services:
        web:
          volumes:
            - type: tmpfs
              target: /variant-scratch
              tmpfs:
                mode: 750
`,
          ),
        );
        const lint = yield* context.runCli(
          'lando app:config:lint --jq \'.result.violations | map(select(.severity == "warning" and .path[-1] == "mode") | {path, suggestion})\'',
        );
        expect(JSON.parse(lint.stdout)).toEqual(
          expect.arrayContaining([
            {
              path: ["services", "web", "configs", 0, "mode"],
              suggestion: expect.stringContaining('"0440"'),
            },
            {
              path: ["services", "web", "configs", 5, "mode"],
              suggestion: expect.stringContaining('"0440"'),
            },
            {
              path: ["services", "web", "secrets", 0, "mode"],
              suggestion: expect.stringContaining('"0644"'),
            },
            {
              path: ["services", "web", "volumes", 0, "tmpfs", "mode"],
              suggestion: expect.stringContaining("`0755`"),
            },
            {
              path: ["variants", 0, "config", "services", "web", "volumes", 0, "tmpfs", "mode"],
              suggestion: expect.stringContaining("`0750`"),
            },
          ]),
        );
        expect(JSON.parse(lint.stdout)).toHaveLength(5);
      }),
  },
  {
    id: "ordinary-decimal-bits",
    reason:
      "Ordinary numeric permission bits, and octal modes whose value looks like another octal, get no advice.",
    tags: ["compose"],
    layer: "scenario",
    run: (context) =>
      Effect.gen(function* () {
        const grants = [420, 511, 416, 256, 292, 493, "0670"]
          .map((mode) => `      - source: ini\n        target: /mode-${mode}\n        mode: ${mode}\n`)
          .join("");
        yield* Effect.promise(() =>
          Bun.write(
            join(context.testDir, ".lando.yml"),
            `name: decimal-bits
configs:
  ini:
    file: ./.lando.yml
services:
  web:
    type: compose
    image: alpine
    configs:
${grants}`,
          ),
        );
        const lint = yield* context.runCli(
          "lando app:config:lint --jq '[.result.violations[] | select(.path[-1] == \"mode\")]'",
        );
        expect(JSON.parse(lint.stdout)).toEqual([]);
      }),
  },
  {
    id: "compose-permission-modes",
    reason: "Leading-zero permission modes from a Compose include and a local override use octal (#4021).",
    tags: ["compose"],
    layer: "scenario",
    run: (context) =>
      Effect.gen(function* () {
        const write = (file: string, content: string) =>
          Effect.promise(() => Bun.write(join(context.testDir, file), content));
        yield* write(".lando.yml", "name: modes\nincludes:\n  - source: ./compose.yml\n    kind: compose\n");
        yield* write("ini.txt", "value\n");
        yield* write(
          "compose.yml",
          `configs:
  ini:
    file: ./ini.txt
secrets:
  key:
    file: ./ini.txt
services:
  web:
    image: alpine
    environment:
      PIN: 0123
    configs:
      - source: ini
        mode: 0440
    secrets:
      - source: key
        mode: 0440
    volumes:
      - type: tmpfs
        target: /scratch
        tmpfs:
          mode: 0777
`,
        );
        yield* write(
          ".lando.local.yml",
          `services:
  web:
    volumes:
      - type: tmpfs
        target: /scratch
        tmpfs:
          mode: 0440
`,
        );

        const result = yield* context.runCli(
          "lando app:config --jq '.result.landofile.services.web | [.configs[0].mode, .secrets[0].mode, .volumes[0].tmpfs.mode, .environment.PIN]'",
        );
        expect(result.exitCode, result.stderr || result.stdout).toBe(0);
        expect(JSON.parse(result.stdout)).toEqual([288, 288, 288, "123"]);
      }),
  },
  {
    id: "configs-file-mode-lifecycle",
    reason:
      "Editing a configs file with mode serves the new content on restart, prunes the old copy, and destroy removes the app's private-mount directory.",
    tags: ["docs", "config", "compose"],
    layer: "e2e",
    timeout: 180_000,
    run: (context) =>
      Effect.gen(function* () {
        const appDir = join(context.testDir, "file-mode-lifecycle");
        const configFile = join(appDir, "demo.conf");
        const canonicalRoot = yield* Effect.promise(async () => {
          await mkdir(appDir, { recursive: true });
          await writeFile(configFile, "version=1\n");
          await writeFile(
            join(appDir, ".lando.yml"),
            `name: file-mode-lifecycle
services:
  worker:
    type: compose
    image: alpine:3.20
    appMount: false
    command: sleep infinity
    configs:
      - source: demo
        target: /etc/demo.conf
        mode: "0444"
configs:
  demo:
    file: ./demo.conf
`,
          );
          return realpath(appDir);
        });

        const { userDataRoot } = makeLandoPaths().roots;
        const ownerDir = privateMountsOwnerDir(userDataRoot, appIdentityKey("owner", canonicalRoot));

        yield* runChecked(context, "lando version", { enter: "file-mode-lifecycle" });
        const checkpoint = yield* context.deferCleanup(
          [context.runCli("lando destroy -y --format=json")],
          true,
        );
        checkpoint();

        yield* runChecked(context, "lando start --format=json");
        const firstRead = yield* runChecked(context, "lando exec worker -- cat /etc/demo.conf");
        expect(firstRead.trim()).toBe("version=1");
        const firstCopies = yield* Effect.promise(() => listFiles(ownerDir));
        expect(firstCopies).toHaveLength(1);

        yield* Effect.promise(() => writeFile(configFile, "version=2\n"));
        yield* runChecked(context, "lando restart --format=json");
        const secondRead = yield* runChecked(context, "lando exec worker -- cat /etc/demo.conf");
        expect(secondRead.trim()).toBe("version=2");
        const secondCopies = yield* Effect.promise(() => listFiles(ownerDir));
        expect(secondCopies).toHaveLength(1);
        expect(secondCopies[0]).not.toBe(firstCopies[0]);

        yield* runChecked(context, "lando destroy -y --format=json");
        expect(existsSync(ownerDir)).toBe(false);
      }),
  },
];
