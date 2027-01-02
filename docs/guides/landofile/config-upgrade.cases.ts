import { expect } from "bun:test";
import { join } from "node:path";
import type { ScenarioContext } from "@lando/core/testing";
import { Effect } from "effect";
import type { GuideCase } from "../../../scripts/guides/guide-case.ts";

const example = {
  id: "fixture.example-env",
  reason: "The example app reads this setting.",
  appliesTo: { serviceTypes: ["nginx"] },
  changes: [{ op: "set", path: "environment.EXAMPLE", value: "1" }],
};
const conflicting = {
  id: "fixture.other-env",
  reason: "Another app reads a different value.",
  changes: [{ op: "set", path: "environment.EXAMPLE", value: "2" }],
};

/** An app with one nginx service, and a way to link plugins that recommend upgrades for it. */
const fixture = Effect.fnUntraced(function* (context: ScenarioContext) {
  const app = join(context.testDir, "app");
  const landofile = join(app, ".lando.yml");
  const states = join(context.testDir, "data", "config-upgrades.json");
  const env = {
    LANDO_USER_DATA_ROOT: join(context.testDir, "data"),
    LANDO_USER_CACHE_ROOT: join(context.testDir, "cache"),
    LANDO_USER_CONF_ROOT: join(context.testDir, "conf"),
  };
  yield* Effect.promise(() => Bun.write(landofile, "name: upgrades\nservices:\n  web:\n    type: nginx\n"));
  const cli = (...argv: readonly string[]) => context.runCli(argv, { cwd: app, env });
  const json = (...argv: readonly string[]) =>
    Effect.map(cli(...argv, "--format=json"), (run) => ({
      exitCode: run.exitCode,
      envelope: JSON.parse(run.stdout),
    }));
  const link = Effect.fnUntraced(function* (name: string, configUpgrades: readonly unknown[]) {
    const directory = join(context.testDir, name);
    const landoPlugin = {
      name,
      version: "1.0.0",
      api: 4,
      entry: "./index.js",
      contributes: { configUpgrades },
    };
    yield* Effect.promise(async () => {
      await Bun.write(
        join(directory, "package.json"),
        JSON.stringify({ name, version: "1.0.0", type: "module", main: "./index.js", landoPlugin }),
      );
      await Bun.write(
        join(directory, "index.js"),
        `export const plugin = { name: ${JSON.stringify(name)} };\n`,
      );
    });
    return yield* cli("meta:plugin:link", directory);
  });
  const doctor = Effect.map(
    json("doctor", "--app", "--section", "config-upgrades"),
    ({ envelope: { result } }) => ({
      checks: result.checks.filter(({ section }: { section: string }) => section === "config-upgrades"),
      skipped: result.skipped,
    }),
  );
  return { landofile, states, cli, json, link, doctor };
});

export const cases: readonly GuideCase[] = [
  {
    id: "duplicate-upgrade-ids",
    reason: "Two plugins that declare one upgrade id are both named, and doctor skips the whole section.",
    tags: ["config", "upgrade", "doctor"],
    layer: "scenario",
    run: (context) =>
      Effect.gen(function* () {
        const { link, json, doctor } = yield* fixture(context);
        for (const name of ["fixture-one", "fixture-two"])
          expect((yield* link(name, [example])).exitCode).toBe(0);
        const { exitCode, envelope } = yield* json("app:config:upgrade");
        expect(exitCode).toBe(1);
        expect(envelope.error._tag).toBe("PluginDescriptorMismatchError");
        for (const name of ["fixture-one", "fixture-two", example.id])
          expect(envelope.error.message).toContain(name);
        expect(yield* doctor).toEqual({
          checks: [],
          skipped: [{ section: "config-upgrades", reason: envelope.error.message }],
        });
      }),
  },
  {
    id: "misspelled-upgrade-key",
    reason: "A misspelled key in an upgrade entry fails the plugin link and names the key's path.",
    tags: ["config", "upgrade", "plugins"],
    layer: "scenario",
    run: (context) =>
      Effect.gen(function* () {
        const { link } = yield* fixture(context);
        const { appliesTo, ...entry } = example;
        const linked = yield* link("fixture-upgrades", [{ ...entry, appliesto: appliesTo }]);
        expect(linked.exitCode).toBe(1);
        expect(linked.stdout + linked.stderr).toContain("contributes.configUpgrades[0].appliesto");
      }),
  },
  {
    id: "upgrade-flag-combinations",
    reason: "Flags that need an id or exclude each other are usage errors that record nothing.",
    tags: ["config", "upgrade"],
    layer: "scenario",
    run: (context) =>
      Effect.gen(function* () {
        const { states, link, cli } = yield* fixture(context);
        yield* link("fixture-upgrades", [example]);
        for (const args of [
          ["--dismiss"],
          ["--dry-run"],
          ["--local"],
          [example.id, "--dismiss", "--dry-run"],
          [example.id, "--dismiss", "--local"],
        ])
          expect((yield* cli("app:config:upgrade", ...args)).exitCode, args.join(" ")).toBe(2);
        expect(yield* Effect.promise(() => Bun.file(states).exists())).toBe(false);
      }),
  },
  {
    id: "unrecordable-dismissal",
    reason: "A dismissal Lando cannot record fails instead of reporting success.",
    tags: ["config", "upgrade"],
    layer: "scenario",
    run: (context) =>
      Effect.gen(function* () {
        const { states, link, json } = yield* fixture(context);
        yield* link("fixture-upgrades", [example]);
        yield* Effect.promise(() => Bun.write(states, "{broken"));
        const { exitCode, envelope } = yield* json("app:config:upgrade", example.id, "--dismiss");
        expect(exitCode).toBe(1);
        expect(envelope.error._tag).toBe("StateStoreError");
      }),
  },
  {
    id: "doctor-upgrade-states",
    reason:
      "Doctor names conflicting upgrades, drops the conflict once one is dismissed, passes when none are left, and skips an unreadable Landofile.",
    tags: ["config", "upgrade", "doctor"],
    layer: "scenario",
    run: (context) =>
      Effect.gen(function* () {
        const { landofile, link, cli, doctor } = yield* fixture(context);
        yield* link("fixture-upgrades", [example, conflicting]);
        expect((yield* doctor).checks).toMatchObject([
          {
            subject: example.id,
            status: "warn",
            context: {
              changes: ['set services.web.environment.EXAMPLE to "1"'],
              conflictsWith: [conflicting.id],
            },
          },
          { subject: conflicting.id, status: "warn", context: { conflictsWith: [example.id] } },
        ]);

        yield* cli("app:config:upgrade", example.id, "--dismiss");
        const [dismissed, pending] = (yield* doctor).checks;
        expect(dismissed).toMatchObject({ status: "pass", context: { status: "dismissed" } });
        expect(pending).toMatchObject({ subject: conflicting.id, status: "warn" });
        expect(pending.context).not.toHaveProperty("conflictsWith");

        const applied = yield* cli("app:config:upgrade", conflicting.id);
        expect(applied.stdout).toContain('set services.web.environment.EXAMPLE to "2"');
        expect(applied.stdout).toContain("Run `lando start` to use it.");
        expect((yield* doctor).checks).toMatchObject([{ status: "pass", context: {} }]);

        yield* Effect.promise(() => Bun.write(landofile, "name: [broken\n"));
        expect((yield* doctor).skipped).toEqual([{ section: "config-upgrades", reason: expect.any(String) }]);
      }),
  },
];
