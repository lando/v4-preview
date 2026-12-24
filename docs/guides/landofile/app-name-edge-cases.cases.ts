import { expect } from "bun:test";
import { join } from "node:path";
import { Effect } from "effect";
import type { GuideCase } from "../../../scripts/guides/guide-case.ts";

const services = "services:\n  web:\n    type: node:22\n";

const appIn = (context: Parameters<GuideCase["run"]>[0]) => {
  const path = (file: string) => join(context.testDir, file);
  return {
    path,
    read: (file = ".lando.yml") => Effect.promise(() => Bun.file(path(file)).text()),
    write: (content: string, file = ".lando.yml") => Effect.promise(() => Bun.write(path(file), content)),
    run: Effect.fnUntraced(function* (exitCode: number, command: string) {
      const result = yield* context.runCli(`lando app:config${command} --format=json`);
      expect(result.exitCode, result.stdout + result.stderr).toBe(exitCode);
      return JSON.parse(result.stdout);
    }),
  };
};

export const cases: readonly GuideCase[] = [
  {
    id: "config-write-refuses-reserved-names",
    reason: "A config write that would give the app a reserved name leaves the file alone.",
    tags: ["config"],
    layer: "scenario",
    run: (context) =>
      Effect.gen(function* () {
        const app = appIn(context);
        const before = `name: shop\n${services}`;
        yield* app.write(before);
        const scratch = yield* app.run(1, " set name scratch-shop-a1b2c3");
        expect(scratch.error).toMatchObject({
          _tag: "AppIdReservedError",
          suggested: "shop-a1b2c3",
          remediation: expect.stringContaining("name: shop-a1b2c3"),
        });
        for (const command of [" set name global", " set name global --dry-run"])
          expect((yield* app.run(1, command)).error._tag).toBe("AppIdReservedError");
        yield* app.write(`#!/bin/sh\nsed -i.bak 's/^name: .*/name: global/' "$1"\n`, "rename.sh");
        yield* Effect.promise(() => Bun.$`chmod +x ${app.path("rename.sh")}`.quiet());
        const edited = yield* app.run(1, ` edit --editor ${app.path("rename.sh")}`);
        expect(edited.error._tag).toBe("AppIdReservedError");
        expect(yield* app.read()).toBe(before);
      }),
  },
  {
    id: "config-write-judges-the-composed-name",
    reason: "The name that counts is the one left after every Landofile layer is merged.",
    tags: ["config"],
    layer: "scenario",
    run: (context) =>
      Effect.gen(function* () {
        const app = appIn(context);
        const before = `name: shop\n${services}`;
        yield* app.write(before);
        yield* app.write("name: global\n", ".lando.dist.yml");
        expect((yield* app.run(1, " unset name")).error._tag).toBe("AppIdReservedError");
        expect(yield* app.read()).toBe(before);
        yield* app.write("name: my-shop\n", ".lando.local.yml");
        yield* app.run(0, " set name global");
        expect(yield* app.read()).toContain("name: global");
      }),
  },
  {
    id: "config-write-keeps-a-reserved-app-editable",
    reason: "An app that already has a reserved name can still be linted, edited, and renamed.",
    tags: ["config"],
    layer: "scenario",
    run: (context) =>
      Effect.gen(function* () {
        const app = appIn(context);
        yield* app.write(`name: Scratch Old Facade\n${services}`);
        const lint = yield* app.run(1, ":lint");
        expect(lint.result.violations).toContainEqual(
          expect.objectContaining({
            severity: "error",
            path: ["name"],
            message: expect.stringContaining("used by scratch apps"),
            suggestion: expect.stringContaining("name: old-facade"),
          }),
        );
        yield* app.run(0, " set services.web.environment.MODE test");
        expect((yield* app.run(1, " set name global")).error._tag).toBe("AppIdReservedError");
        yield* app.run(0, " set name old-facade");
        yield* app.run(0, ":lint");
        // A file that cannot load yet can still be repaired one key at a time.
        yield* app.write("name: global\nservices:\n  web:\n    type: 22\n");
        yield* app.run(0, " set services.web.type node:22");
      }),
  },
];
