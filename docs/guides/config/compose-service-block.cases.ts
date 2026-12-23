import { expect } from "bun:test";
import { join } from "node:path";
import { Effect } from "effect";
import type { GuideCase } from "../../../scripts/guides/guide-case.ts";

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
        mode: 440
      - source: ini
        target: /decimal
        mode: 292
      - source: ini
        target: /octal
        mode: 0400
    secrets:
      - source: key
        mode: 644
    volumes:
      - type: tmpfs
        target: /scratch
        tmpfs:
          mode: 755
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
              path: ["services", "web", "secrets", 0, "mode"],
              suggestion: expect.stringContaining('"0644"'),
            },
            {
              path: ["services", "web", "volumes", 0, "tmpfs", "mode"],
              suggestion: expect.stringContaining("`0755`"),
            },
          ]),
        );
        expect(JSON.parse(lint.stdout)).toHaveLength(3);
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
];
