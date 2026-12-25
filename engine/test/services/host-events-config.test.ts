import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { parseMinimalYaml } from "@lando/paths/yaml-min";
import { emitLandofileYaml } from "@lando/sdk/landofile";
import { ConfigService } from "@lando/sdk/services";
import { Effect } from "effect";

import { isExcludedFromUserAppDefaults } from "../../src/planner/app-defaults.ts";
import { GlobalConfigSnapshot, layer } from "../../src/services/config.ts";

const loadConfigFailure = () =>
  Effect.runSync(
    Effect.flatMap(ConfigService, (service) => service.load).pipe(Effect.provide(layer), Effect.flip),
  );

const previous = new Map<string, string>();

beforeEach(async () => {
  for (const [key, value] of Object.entries(process.env)) {
    if (key.startsWith("LANDO_") && value !== undefined) {
      previous.set(key, value);
      delete process.env[key];
    }
  }
});

afterEach(async () => {
  for (const key of Object.keys(process.env)) if (key.startsWith("LANDO_")) delete process.env[key];
  for (const [key, value] of previous) process.env[key] = value;
  previous.clear();
});

const withConfRoot = async (
  write: (dir: string) => Promise<void>,
  run: (dir: string) => void | Promise<void>,
) => {
  const dir = await mkdtemp(join(tmpdir(), "lando-host-events-config-"));
  process.env.LANDO_USER_CONF_ROOT = dir;
  process.env.LANDO_USER_DATA_ROOT = join(dir, "data");
  process.env.LANDO_USER_CACHE_ROOT = join(dir, "cache");
  try {
    await write(dir);
    await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
};

describe("config.yml hostEvents load", () => {
  test("rejects a container step in pre-start and names config.yml hostEvents.<event>[i]", async () => {
    await withConfRoot(
      (dir) => writeFile(join(dir, "config.yml"), "hostEvents:\n  pre-start:\n    - echo container\n"),
      () => {
        expect(loadConfigFailure()).toMatchObject({
          issues: [
            {
              path: ["hostEvents", "pre-start", 0],
              message: expect.stringMatching(/config\.yml hostEvents\.pre-start\[0\]/),
            },
          ],
        });
      },
    );
  });

  test("rejects unknown hostEvents fields at load", async () => {
    await withConfRoot(
      (dir) =>
        writeFile(
          join(dir, "config.yml"),
          'hostEvents:\n  pre-start:\n    - cmd: echo host\n      service: ":host"\n      task: nope\n',
        ),
      () => {
        expect(loadConfigFailure().issues).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              message: expect.stringMatching(/config\.yml hostEvents\.pre-start\[0\] rejects "task"/),
            }),
          ]),
        );
      },
    );
  });

  test("names the bad key for a misspelled event and a forbidden field", async () => {
    await withConfRoot(
      (dir) =>
        writeFile(
          join(dir, "config.yml"),
          'hostEvents:\n  pre-strat:\n    - cmd: echo host\n      service: ":host"\n',
        ),
      () => {
        expect(loadConfigFailure().issues).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              message: expect.stringMatching(/config\.yml hostEvents\.pre-strat rejects "pre-strat"/),
            }),
          ]),
        );
      },
    );
    await withConfRoot(
      (dir) =>
        writeFile(
          join(dir, "config.yml"),
          'hostEvents:\n  post-start:\n    - cmd: echo host\n      service: ":host"\n      env: nope\n',
        ),
      () => {
        expect(loadConfigFailure().issues).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              message: expect.stringMatching(/config\.yml hostEvents\.post-start\[0\] rejects "env"/),
            }),
          ]),
        );
      },
    );
  });

  test("rejects an unquoted command that loses its closing quote at a comment", async () => {
    await withConfRoot(
      (dir) =>
        writeFile(
          join(dir, "config.yml"),
          'hostEvents:\n  pre-start:\n    - cmd: echo "a #b"\n      service: ":host"\n',
        ),
      () => {
        expect(loadConfigFailure().issues).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ message: expect.stringContaining("Quote the whole value") }),
          ]),
        );
      },
    );
  });

  test("warns with the file and key when a path-like root value decodes with control characters", async () => {
    await withConfRoot(
      (dir) => writeFile(join(dir, "config.yml"), 'userDataRoot: "C:\\temp\\new"\n'),
      (dir) => {
        const parsed = parseMinimalYaml('userDataRoot: "C:\\temp\\new"\n');
        expect(String(parsed.userDataRoot)).toMatch(/\t|\n/);
        const snapshot = Effect.runSync(
          Effect.flatMap(GlobalConfigSnapshot, Effect.succeed).pipe(Effect.provide(layer)),
        );
        expect(snapshot.warnings).toEqual([
          {
            code: "LANDO_CONFIG_CONTROL_CHARACTER",
            message:
              "config.yml userDataRoot decoded with control characters. Double-quoted YAML treats \\t and \\n as escapes.",
            remediation: "Use single quotes or \\\\.",
            context: { path: "userDataRoot", file: join(dir, "config.yml") },
          },
        ]);
        expect(JSON.stringify(snapshot.warnings)).not.toContain("temp");
      },
    );
  });

  test("attributes a control-character warning to the env layer, never to a made-up file", async () => {
    // Given a root value the environment supplies with a decoded control character.
    await withConfRoot(
      () => Promise.resolve(),
      () => {
        process.env.LANDO_USER_DATA_ROOT = "/tmp/lando\tdata";
        // When the snapshot decodes the source stack.
        const snapshot = Effect.runSync(
          Effect.flatMap(GlobalConfigSnapshot, Effect.succeed).pipe(Effect.provide(layer)),
        );
        // Then the warning names the env layer and carries no file.
        expect(snapshot.warnings).toEqual([
          {
            code: "LANDO_CONFIG_CONTROL_CHARACTER",
            message: expect.stringContaining("userDataRoot"),
            remediation: expect.stringContaining("LANDO_USER_DATA_ROOT"),
            context: { path: "userDataRoot", layer: "env" },
          },
        ]);
        expect(JSON.stringify(snapshot.warnings)).not.toMatch(/YAML|single quotes|lando\\tdata/u);
      },
    );
  });

  test("warns about a misspelled top-level key without failing load", async () => {
    await withConfRoot(
      (dir) =>
        writeFile(
          join(dir, "config.yml"),
          'hostEvent:\n  pre-start:\n    - cmd: echo host\n      service: ":host"\n',
        ),
      (dir) => {
        const snapshot = Effect.runSync(
          Effect.flatMap(GlobalConfigSnapshot, Effect.succeed).pipe(Effect.provide(layer)),
        );
        expect(snapshot.config.hostEvents).toBeUndefined();
        const warnings = snapshot.warnings;
        expect(warnings).toEqual([
          {
            code: "LANDO_CONFIG_UNKNOWN_KEY",
            message: 'Unknown config.yml key "hostEvent".',
            remediation: 'Did you mean "hostEvents"?',
            context: { path: "hostEvent", file: join(dir, "config.yml") },
          },
        ]);
        expect(Effect.runSync(snapshot.takeWarnings)).toEqual(warnings);
        expect(Effect.runSync(snapshot.takeWarnings)).toEqual([]);
        expect(snapshot.warnings).toEqual(warnings);
      },
    );
  });

  test("round-trips hostEvents through emitLandofileYaml and yaml-min", async () => {
    const hostEvents = {
      "pre-start": [
        { cmd: 'echo "hi"', service: ":host" },
        { cmd: "echo 'hi'", service: ":host" },
        { cmd: "echo a #b", service: ":host" },
        { cmd: "echo `: `", service: ":host" },
        { cmd: "- leading", service: ":host" },
      ],
    };
    let current: unknown = { hostEvents };
    for (let cycle = 0; cycle < 4; cycle += 1) {
      current = parseMinimalYaml(emitLandofileYaml(current as Record<string, unknown>));
    }
    expect(current).toEqual({ hostEvents });
  });

  test("excludes the global app and scratch apps from hostEvents", () => {
    const paths = { globalAppRoot: "/home/user/.lando/global", scratchDir: "/tmp/lando-scratch" };
    expect(isExcludedFromUserAppDefaults("global", "/apps/site", paths)).toBe(true);
    expect(isExcludedFromUserAppDefaults("site", "/home/user/.lando/global", paths)).toBe(true);
    expect(isExcludedFromUserAppDefaults("scratch", "/tmp/lando-scratch/work", paths)).toBe(true);
    expect(isExcludedFromUserAppDefaults("site", "/apps/site", paths)).toBe(false);
  });
});

test("config load is fail-loud for hostEvents and still returns Effect failures", async () => {
  await withConfRoot(
    (dir) => writeFile(join(dir, "config.yml"), "hostEvents:\n  post-destroy:\n    - echo gone\n"),
    async () => {
      const result = await Effect.runPromise(
        Effect.result(
          Effect.gen(function* () {
            const service = yield* ConfigService;
            return yield* service.load;
          }).pipe(Effect.provide(layer)),
        ),
      );
      expect(result._tag).toBe("Failure");
      if (result._tag !== "Failure") return;
      expect(result.failure.issues?.[0]?.path).toEqual(["hostEvents", "post-destroy", 0]);
      expect(result.failure.remediation).toContain("lando config edit");
    },
  );
});
