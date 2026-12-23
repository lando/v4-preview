import { expect } from "bun:test";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { ScenarioContext } from "@lando/core/testing";
import { Effect } from "effect";
import type { GuideCase } from "../../scripts/guides/guide-case.ts";

const runIn = (context: ScenarioContext, cwd: string) =>
  Effect.fnUntraced(function* (exit: number, ...args: string[]) {
    const { exitCode, stdout, stderr } = yield* context.runCli([...args, "--format=json"], { cwd });
    expect(exitCode, stdout + stderr).toBe(exit);
    const envelope = JSON.parse(stdout);
    return exit === 0 ? envelope.result : envelope.error;
  });

const appWith = Effect.fnUntraced(function* (context: ScenarioContext, services: string) {
  const root = join(context.testDir, "app");
  const landofile = `name: shop\nruntime: 4\nservices:\n${services}`;
  yield* Effect.promise(async () => {
    await mkdir(root);
    await writeFile(join(root, ".lando.yml"), landofile);
  });
  return { root, landofile, run: runIn(context, root) };
});

export const cases: readonly GuideCase[] = [
  {
    id: "node-app",
    reason: "A Node app gets the inbox and is told the SMTP address, and its own service is left alone",
    tags: ["template", "mailpit"],
    layer: "scenario",
    run: (context) =>
      Effect.gen(function* () {
        const { root, run } = yield* appWith(context, "  web:\n    type: node:22\n");
        const added = yield* run(0, "create", "mailpit", "--add");
        expect(added).toMatchObject({ status: "created", mode: "add", answers: {} });
        expect((yield* run(0, "app:config")).landofile.services).toEqual({
          web: { type: "node:22" },
          mailpit: { type: "mailpit" },
        });
        const second = yield* context.runCli(["create", "mailpit", "--add", "--name", "inbox"], {
          cwd: root,
        });
        expect(second.stdout + second.stderr).toContain("SMTP host inbox and port 1025");
      }),
  },
  {
    id: "lamp-recipe-app",
    reason: "A recipe's PHP service sends to the inbox without being named",
    tags: ["template", "mailpit"],
    layer: "scenario",
    run: (context) =>
      Effect.gen(function* () {
        yield* runIn(context, context.testDir)(0, "init", "lamp", "--recipe", "lamp", "--yes");
        const run = runIn(context, join(context.testDir, "lamp"));
        yield* run(0, "create", "mailpit", "--add");
        // Without `mailFrom`, the mailpit type connects every PHP service.
        expect((yield* run(0, "app:config")).landofile.services.mailpit).toEqual({ type: "mailpit" });
        yield* run(0, "app:cache:refresh");
      }),
  },
  {
    id: "same-named-service",
    reason: "A service already called mailpit stops the run before anything is written",
    tags: ["template", "mailpit"],
    layer: "scenario",
    run: (context) =>
      Effect.gen(function* () {
        const { root, landofile, run } = yield* appWith(context, "  mailpit:\n    type: node:22\n");
        expect(yield* run(1, "create", "mailpit", "--add")).toMatchObject({
          _tag: "TemplateRequirementError",
          remediation: expect.stringContaining("--name"),
        });
        expect(yield* Effect.promise(() => readdir(root))).toEqual([".lando.yml"]);
        expect(yield* Effect.promise(() => readFile(join(root, ".lando.yml"), "utf8"))).toBe(landofile);
      }),
  },
  {
    id: "inbox-without-mail",
    reason:
      "A project's own inbox that takes no mail doesn't stop the new one from taking it, whatever its key order",
    tags: ["template", "mailpit"],
    layer: "scenario",
    run: (context) =>
      Effect.gen(function* () {
        const { run } = yield* appWith(context, "  audit:\n    mailFrom: false\n    type: mailpit\n");
        yield* run(0, "create", "mailpit", "--add");
        expect((yield* run(0, "app:config")).landofile.services.mailpit).toEqual({ type: "mailpit" });
      }),
  },
  {
    id: "two-instances",
    reason: "PHP mail keeps going to the first inbox after a second one is added, and repeats change nothing",
    tags: ["template", "mailpit"],
    layer: "scenario",
    run: (context) =>
      Effect.gen(function* () {
        const { run } = yield* appWith(context, "  web:\n    type: php:8.4\n");
        yield* run(0, "create", "mailpit", "--add");
        yield* run(0, "create", "mailpit", "--add", "--name", "audit");
        const { services } = (yield* run(0, "app:config")).landofile;
        expect(services.mailpit).toEqual({ type: "mailpit" });
        expect(services.audit).toEqual({ type: "mailpit", mailFrom: false });
        for (const name of [[], ["--name", "audit"]])
          expect((yield* run(0, "create", "mailpit", "--add", ...name)).files).toEqual([]);
        yield* run(0, "app:cache:refresh");
      }),
  },
];
