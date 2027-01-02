import { expect } from "bun:test";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { LandofileWriteValidationError } from "@lando/sdk/errors";
import type { LandoCommandWarning } from "@lando/sdk/schema";
import { Effect } from "effect";
import type { GuideCase } from "../../../scripts/guides/guide-case.ts";

export const cases: readonly GuideCase[] = [
  {
    id: "repair-advice-for-stored-keys-only",
    reason: "A rejected registry name needs a corrected write, not an unset of an unwritten key",
    tags: ["config", "cli"],
    layer: "scenario",
    run: (context) =>
      Effect.gen(function* () {
        const conf = join(context.testDir, "registry-config");
        const file = join(conf, "config.yml");
        const env = { LANDO_USER_CONF_ROOT: conf };
        const path = ["registryMirrors", "index.docker.io"];
        const before = "{}\n";
        yield* Effect.promise(() => mkdir(conf));
        yield* Effect.promise(() => writeFile(file, before));

        const rejected = yield* context.runCli(
          [
            "lando",
            "config",
            "set",
            'registryMirrors["index.docker.io"]',
            '["mirror.gcr.io"]',
            "--type",
            "json",
            "--format=json",
          ],
          { env },
        );
        expect(rejected.exitCode).toBe(1);
        const { error }: { readonly error: LandofileWriteValidationError } = JSON.parse(rejected.stdout);
        expect(error).toMatchObject({
          _tag: "LandofileWriteValidationError",
          issues: [
            {
              path,
              kind: "key-name",
              source: { layer: "config-file" },
              suggestion: expect.any(String),
            },
          ],
        });
        expect(error.remediation).toContain("Write docker.io");
        expect(error.remediation).not.toContain("lando config unset");
        expect(error.issues[0]?.suggestion).not.toContain("lando config unset");
        expect(yield* Effect.promise(() => readFile(file, "utf8"))).toBe(before);

        yield* Effect.promise(() =>
          writeFile(file, 'registryMirrors: { index.docker.io: ["mirror.gcr.io"] }\n'),
        );
        const validated = yield* context.runCli("lando config validate --format=json", { env });
        expect(validated.exitCode).toBe(1);
        const repairIssue = {
          path,
          kind: "key-name",
          suggestion: expect.stringContaining("lando config unset"),
        };
        expect(JSON.parse(validated.stdout).error.issues).toMatchObject([repairIssue]);

        const repaired = yield* context.runCli("lando config set logLevel debug --format=json", { env });
        expect(repaired.exitCode).toBe(0);
        expect(JSON.parse(repaired.stdout).warnings).toContainEqual(
          expect.objectContaining({
            code: "LANDO_CONFIG_PREEXISTING_ISSUES",
            issues: [expect.objectContaining(repairIssue)],
          }),
        );
      }),
  },
  {
    id: "repair-missing-host-event-field",
    reason: "A missing child of a stored host event still needs an on-disk repair",
    tags: ["config", "cli"],
    layer: "scenario",
    run: (context) =>
      Effect.gen(function* () {
        const file = join(context.testDir, "config.yml");
        const env = { LANDO_USER_CONF_ROOT: context.testDir };
        yield* Effect.promise(() => writeFile(file, 'hostEvents:\n  pre-start:\n    - service: ":host"\n'));

        const written = yield* context.runCli("lando config set logLevel debug --format=json", { env });
        expect(written.exitCode).toBe(0);
        expect(JSON.parse(written.stdout).warnings).toContainEqual(
          expect.objectContaining({
            code: "LANDO_CONFIG_PREEXISTING_ISSUES",
            issues: [
              expect.objectContaining({
                kind: "missing",
                path: ["hostEvents", "pre-start", 0, "cmd"],
                source: { layer: "config-file", file, path: ["hostEvents", "pre-start", 0] },
                suggestion: expect.stringContaining("lando config edit"),
              }),
            ],
          }),
        );
      }),
  },
  {
    id: "repair-anchor-without-stale-line",
    reason: "An unrelated write can move the YAML definition that a remaining issue points to",
    tags: ["config", "cli"],
    layer: "scenario",
    run: (context) =>
      Effect.gen(function* () {
        const file = join(context.testDir, "config.yml");
        const env = { LANDO_USER_CONF_ROOT: context.testDir };
        const router = "router:\n  httpPort: &bad 99999\n  httpsPort: *bad\n";
        yield* Effect.promise(() => writeFile(file, `logLevel: debug\n${router}`));

        const written = yield* context.runCli("lando config unset logLevel --format=json", { env });
        expect(written.exitCode).toBe(0);
        expect(yield* Effect.promise(() => readFile(file, "utf8"))).toBe(router);
        const { warnings }: { readonly warnings: readonly LandoCommandWarning[] } = JSON.parse(
          written.stdout,
        );
        const warning = warnings.find(({ code }) => code === "LANDO_CONFIG_PREEXISTING_ISSUES");
        const path = ["router", "httpsPort"];
        const issue = warning?.issues?.find(({ path }) => path[0] === "router" && path[1] === "httpsPort");
        expect(issue).toMatchObject({ path, source: { layer: "config-file", file, path } });
        expect(issue?.suggestion).toContain("router.httpPort");
        expect(issue?.suggestion).toContain(file);
        expect(issue?.suggestion).not.toMatch(/\bline \d+/);

        const validated = yield* context.runCli("lando config validate --format=json", { env });
        expect(validated.exitCode).toBe(1);
        expect(JSON.parse(validated.stdout).error.issues).toContainEqual(
          expect.objectContaining({ path, suggestion: expect.stringContaining("router.httpPort at line 2") }),
        );
      }),
  },
  {
    id: "set-value-file",
    reason:
      "--value-file stores a file or piped stdin as a config.yml value, keeps it out of the confirmation, and is refused when empty or off the set commands",
    tags: ["config", "cli"],
    layer: "scenario",
    run: (context) =>
      Effect.gen(function* () {
        const conf = join(context.testDir, "value-config");
        const env = { LANDO_USER_CONF_ROOT: conf };
        const run = Effect.fnUntraced(function* (exitCode: number, command: string) {
          const result = yield* context.runCli(`lando ${command} --format=json`, { env });
          expect(result.exitCode, result.stdout + result.stderr).toBe(exitCode);
          return JSON.parse(result.stdout);
        });
        const commands = Effect.map(run(0, "config get notify.commands"), ({ result }) => result.value);
        yield* Effect.promise(() => mkdir(conf));
        yield* Effect.promise(() => writeFile(join(conf, "config.yml"), "{}\n"));
        yield* Effect.promise(() =>
          writeFile(join(context.testDir, "commands.yml"), "- app:start\n- app:stop\n"),
        );

        const set = "config set notify.commands --type yaml --value-file commands.yml";
        const preview = yield* run(0, `${set} --dry-run`);
        expect(preview.result).toMatchObject({ changed: true, dryRun: true, key: "notify.commands" });
        expect(preview.result).not.toHaveProperty("value");
        expect(yield* Effect.promise(() => readFile(join(conf, "config.yml"), "utf8"))).toBe("{}\n");
        for (const changed of [true, false]) {
          const confirmed = yield* run(0, set);
          expect(confirmed.result).toMatchObject({ changed, key: "notify.commands" });
          expect(confirmed.result).not.toHaveProperty("value");
          expect(JSON.stringify(confirmed)).not.toContain("app:stop");
        }
        expect(yield* commands).toEqual(["app:start", "app:stop"]);

        yield* Effect.promise(() =>
          writeFile(join(context.testDir, "refused.yml"), "[canary-command, !reset]\n"),
        );
        const refused = yield* run(1, "config set notify.commands --type yaml --value-file refused.yml");
        expect(refused.error._tag).toBe("LandofileWriteValidationError");
        expect(JSON.stringify(refused)).not.toContain("canary");
        expect(yield* commands).toEqual(["app:start", "app:stop"]);

        const max = "services.mailpit.environment.MP_MAX_MESSAGES";
        yield* Effect.promise(() => writeFile(join(context.testDir, "max.txt"), "1000\n"));
        for (const command of ["global:config set", "global:config:set"]) {
          const global = yield* run(0, `${command} ${max} --value-file max.txt --dry-run`);
          expect(global.result).toMatchObject({ dryRun: true, key: max });
          expect(global.result).not.toHaveProperty("value");
        }
        const positional = yield* run(0, `global:config set ${max} 1000 --dry-run`);
        expect(positional.result).toMatchObject({ dryRun: true, key: max });
        expect(positional.result).not.toHaveProperty("value");

        // An argument that repeats the stored list is a no-op, confirmed the same way.
        const argument = yield* run(0, "config set notify.commands '[app:start, app:stop]' --type yaml");
        expect(argument.result).toMatchObject({ changed: false, key: "notify.commands" });
        expect(argument.result).not.toHaveProperty("value");

        // Nothing but a byte-order mark and one newline is a producer that failed.
        yield* Effect.promise(() => writeFile(join(context.testDir, "empty.yml"), "\uFEFF\r\n"));
        const written = yield* Effect.promise(() => readFile(join(conf, "config.yml"), "utf8"));
        for (const [command, reason] of [
          ["config set notify.commands '[app:start]' --value-file commands.yml", "conflict"],
          ["config set notify.commands", "required"],
          ["config set notify.commands --value-file absent.yml", "missing"],
          ["config set notify.commands --type yaml --value-file empty.yml", "empty-content"],
          [`global:config set ${max} --value-file empty.yml`, "empty-content"],
          [`global:config:set ${max} --value-file empty.yml`, "empty-content"],
          ["config get notify.commands --value-file commands.yml", "unsupported"],
          ["config unset notify.commands --value-file -", "unsupported"],
          [`global:config set ${max} 1000 --value-file max.txt`, "conflict"],
          [`global:config:set ${max}`, "required"],
          ["global:config get name --value-file max.txt", "unsupported"],
        ] as const) {
          const { error } = yield* run(2, command);
          expect(error, command).toMatchObject({
            _tag: "CommandInputValidationError",
            field: "value-file",
            reason,
          });
        }
        expect(yield* Effect.promise(() => readFile(join(conf, "config.yml"), "utf8"))).toBe(written);

        // A real child reads the pipe and sees EOF as soon as the value is written.
        const child = yield* context.startCli(
          "lando config set telemetry.enabled --value-file - --format=json",
          { stdin: "pipe" },
        );
        yield* child.write("false\n");
        yield* child.closeInput;
        const piped = yield* child.result;
        expect(piped.exitCode, piped.stdout + piped.stderr).toBe(0);
        expect(JSON.parse(piped.stdout).result).not.toHaveProperty("value");
        const stored = yield* context.runCli("lando config get telemetry.enabled --format=json");
        expect(JSON.parse(stored.stdout).result.value).toBe(false);
        const unset = yield* context.runCli("lando config unset telemetry.enabled --format=json");
        expect(unset.exitCode, unset.stdout + unset.stderr).toBe(0);
      }),
  },
];
