import { expect } from "bun:test";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import type { ScenarioContext } from "@lando/core/testing";
import { Effect } from "effect";
import type { GuideCase } from "../../../scripts/guides/guide-case.ts";

const landofile = (task: string) =>
  [
    "name: tab-demo",
    "services:",
    "  web:",
    "    type: node:22",
    "  cache:",
    "    type: redis:7",
    "tooling:",
    `  ${task}:`,
    "    service: web",
    "    cmd: npm run lint",
    "",
  ].join("\n");

/** What one press of Tab offers after `words`, the last of which is the word being typed. */
const tab = (context: ScenarioContext, ...words: readonly string[]) =>
  Effect.gen(function* () {
    const child = yield* context.startCli([
      "lando",
      "__internal:complete",
      "1",
      "bash",
      String(words.length),
      "lando",
      ...words,
    ]);
    const reply = yield* child.result;
    expect(reply.exitCode, reply.stderr).toBe(0);
    const [header, ...lines] = reply.stdout.trimEnd().split("\n");
    return { files: header === "lando-completion 1 files", values: lines.map((line) => line.split("\t")[0]) };
  });

const ok = (context: ScenarioContext, command: readonly string[]) =>
  Effect.gen(function* () {
    const result = yield* context.runCli(command);
    expect(result.exitCode, `${result.stdout}\n${result.stderr}`).toBe(0);
    return result;
  });

export const cases: readonly GuideCase[] = [
  {
    id: "shell-comes-from-the-login-shell",
    reason: "Without a shell argument the script follows $SHELL, and a shell with no script is refused.",
    tags: ["cli", "completion"],
    layer: "scenario",
    run: (context) =>
      Effect.gen(function* () {
        const zsh = yield* context.runCli("completion", { env: { SHELL: "/usr/bin/zsh" } });
        expect(zsh.exitCode, zsh.stderr).toBe(0);
        expect(zsh.stdout.startsWith("#compdef lando\n")).toBe(true);
        const fish = yield* context.runCli("meta:completion", { env: { SHELL: "/usr/local/bin/fish" } });
        expect(fish.stdout.startsWith("# lando completion 1 fish\n")).toBe(true);

        const ksh = yield* context.runCli("completion --format=json", { env: { SHELL: "/bin/ksh" } });
        if (process.platform === "win32") {
          expect(JSON.parse(ksh.stdout).result.startsWith("# lando completion 1 powershell\n")).toBe(true);
          return;
        }
        expect(ksh.exitCode).toBe(2);
        expect(JSON.parse(ksh.stdout).error).toMatchObject({
          _tag: "CommandInputValidationError",
          field: "shell",
          remediation: expect.stringContaining("lando completion bash"),
        });
      }),
  },
  {
    id: "tab-follows-the-landofile",
    reason: "Tasks and service names are offered only while the saved command list matches the Landofile.",
    tags: ["cli", "completion", "tooling"],
    layer: "scenario",
    run: (context) =>
      Effect.gen(function* () {
        const file = join(context.testDir, ".lando.yml");
        yield* Effect.promise(() => Bun.write(file, landofile("lint")));
        expect((yield* tab(context, "li")).values).toEqual(["list"]);
        expect(yield* tab(context, "exec", "")).toEqual({ files: true, values: [] });

        yield* ok(context, ["app:cache:refresh", "--format=json"]);
        expect((yield* tab(context, "li")).values).toEqual(["lint", "list"]);
        expect(yield* tab(context, "exec", "")).toEqual({ files: true, values: ["cache", "web"] });
        expect(yield* tab(context, "exec", "web", "--", "")).toEqual({ files: true, values: [] });
        expect((yield* tab(context, "logs", "--service", "")).values).toEqual(["cache", "web"]);
        expect((yield* tab(context, "ssh", "--service=w")).values).toEqual(["--service=web"]);
        expect((yield* tab(context, "app:config", "get", "services.")).values).toEqual([
          "services.cache.",
          "services.web.",
        ]);
        expect((yield* tab(context, "start", "--format=")).values).toContain("--format=json");

        yield* Effect.promise(() => Bun.write(file, landofile("tidy")));
        // Tab neither offers the stale list nor rebuilds it, however often it is pressed.
        for (const _ of [1, 2]) {
          expect((yield* tab(context, "li")).values).toEqual(["list"]);
          expect((yield* tab(context, "ti")).values).toEqual([]);
          expect((yield* tab(context, "exec", "")).values).toEqual([]);
        }
        // The app's first start also claims its data name, which must not make the list it saved stale.
        yield* ok(context, ["start", "--format=json"]);
        expect((yield* tab(context, "ti")).values).toEqual(["tidy"]);
        expect((yield* tab(context, "exec", "")).values).toEqual(["cache", "web"]);

        yield* Effect.promise(() => Bun.write(file, landofile("polish")));
        expect((yield* tab(context, "pol")).values).toEqual([]);
        yield* ok(context, ["help"]);
        expect((yield* tab(context, "pol")).values).toEqual(["polish"]);
      }),
  },
  {
    id: "tab-knows-a-linked-plugin",
    reason: "A linked plugin's command, flags, and declared choices complete before the command ever runs.",
    tags: ["cli", "completion", "plugins"],
    layer: "scenario",
    run: (context) =>
      Effect.gen(function* () {
        const checkout = join(context.testDir, "lando-plugin-greet");
        const name = "lando-plugin-greet";
        yield* Effect.promise(async () => {
          await mkdir(checkout, { recursive: true });
          await Bun.write(
            join(checkout, "package.json"),
            JSON.stringify({
              name,
              version: "1.0.0",
              landoPlugin: {
                name,
                version: "1.0.0",
                api: 4,
                entry: "index.ts",
                contributes: { commands: [{ id: "greet:hello", summary: "Print a greeting." }] },
              },
            }),
          );
          await Bun.write(
            join(checkout, "index.ts"),
            `import { Effect, Schema } from "effect";
export const commands = new Map([["greet:hello", async () => ({
  id: "greet:hello", namespace: "greet", bootstrap: "minimal",
  resultSchema: Schema.String, run: () => Effect.succeed("hello"),
  flags: {
    shout: { type: "boolean", description: "Print it in capitals." },
    tone: { type: "option", options: ["warm", "dry"] },
  },
})]]);
`,
          );
        });
        expect((yield* tab(context, "greet")).values).toEqual([]);

        yield* ok(context, ["meta:plugin:link", checkout, "--format=json"]);
        expect((yield* tab(context, "greet")).values).toEqual(["greet:hello"]);
        const flags = (yield* tab(context, "greet:hello", "--")).values;
        expect(flags).toContain("--shout");
        expect(flags).toContain("--tone");
        expect((yield* tab(context, "greet:hello", "--tone", "")).values).toEqual(["warm", "dry"]);

        yield* ok(context, ["meta:plugin:unlink", name, "--format=json"]);
        expect((yield* tab(context, "greet")).values).toEqual([]);
      }),
  },
];
