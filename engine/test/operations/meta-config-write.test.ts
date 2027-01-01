import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { lstat, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConfigError, LandofileWriteValidationError } from "@lando/sdk/errors";
import { EventService } from "@lando/sdk/services";
import { withAdvisoryLockUsing } from "@lando/state-store/lock";
import { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { Cause, Effect, Exit, Option } from "effect";
import { type EditorRunner, config } from "../../src/operations/config.ts";
import { GlobalConfigSources } from "../../src/services/config.ts";
import * as Events from "../../src/services/event-service.ts";

let dir = "";
const configPath = (): string => join(dir, "config.yml");
const seed = (content: string): Promise<void> => writeFile(configPath(), content, "utf8");
const readConfig = (): Promise<string> => readFile(configPath(), "utf8");

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "lando-metacfg-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const configInputs = () => ({
  env: {},
  sources: { user: true, env: false },
  rootOverrides: { userConfRoot: dir, userDataRoot: join(dir, "data") },
});
const run = <A, E>(effect: Effect.Effect<A, E, GlobalConfigSources>): Promise<A> =>
  Effect.runPromise(effect.pipe(Effect.provideService(GlobalConfigSources, configInputs())));
const exit = <A, E>(effect: Effect.Effect<A, E, GlobalConfigSources>) =>
  Effect.runPromiseExit(effect.pipe(Effect.provideService(GlobalConfigSources, configInputs())));

const writeErrorIssues = (result: Exit.Exit<unknown, unknown>): string => {
  if (!Exit.isFailure(result)) return "";
  const error = Option.getOrUndefined(Cause.findErrorOption(result.cause));
  if (error instanceof LandofileWriteValidationError || error instanceof ConfigError)
    return JSON.stringify(error.issues);
  return result.cause.toString();
};

describe("meta config set (S4)", () => {
  test.each([
    ["services.web.type", "services.web.type"],
    ["services[0].type", "'services[0].type'"],
    ["tooling.test.cmd", "tooling.test.cmd"],
  ])("redirects app-only key %s to app config", async (key, shown) => {
    await seed("defaultRenderer: json\n");
    const result = await run(
      Effect.result(config({ subcommand: "set", key, value: "php", configPath: configPath() })),
    );
    expect(result._tag).toBe("Failure");
    if (result._tag !== "Failure") return;
    expect(result.failure).toMatchObject({
      _tag: "LandofileWriteValidationError",
      path: key,
      issues: [{ path: [key.split(/[.[]/u)[0]] }],
      remediation: expect.stringContaining(`lando app:config set ${shown} <value>`),
    });
    expect(await readConfig()).toBe("defaultRenderer: json\n");
  });
  test.each(["set", "unset"] as const)("keeps comments through config %s", async (subcommand) => {
    // Given
    await seed("# host\ndefaultRenderer: json # chosen\n# tail\n");
    // When
    await run(config({ subcommand, key: "defaultRenderer", value: "plain", configPath: configPath() }));
    // Then
    expect(await readFile(configPath(), "utf8")).toBe(
      subcommand === "set" ? "# host\ndefaultRenderer: plain # chosen\n# tail\n" : "# host\n# tail\n",
    );
  });

  test.each([
    ["router.httpPort", "8080", 8080],
    ["gpgAgent.forward", "true", true],
    ["serviceDefaults.environment", '{"TEAM":"platform"}', { TEAM: "platform" }],
  ])("infers %s without a type override", async (key, value, expected) => {
    // Given
    await seed("defaultRenderer: json\n");
    // When
    const result = await run(config({ subcommand: "set", key, value, configPath: configPath() }));
    // Then
    expect(result).toMatchObject({ key, changed: true, affectedPaths: [key.split(".")[0]] });
    expect(result).not.toHaveProperty("value");
    const stored = await run(config({ subcommand: "get", source: "raw", key, configPath: configPath() }));
    expect(stored.subcommand === "get" ? stored.value : undefined).toEqual(expected);
    const validation = await run(config({ subcommand: "validate", configPath: configPath() }));
    expect(validation.subcommand === "validate" && validation.valid).toBe(true);
  });

  test("writes a scalar to config.yml", async () => {
    const result = await run(
      config({ subcommand: "set", key: "defaultRenderer", value: "json", configPath: configPath() }),
    );
    expect(result.subcommand).toBe("set");
    expect(result.changed).toBe(true);
    expect(await readConfig()).toContain("defaultRenderer");
  });

  test("--path is honored when no positional key is given", async () => {
    const result = await run(
      config({ subcommand: "set", path: "defaultRenderer", value: "json", configPath: configPath() }),
    );
    expect(result.key).toBe("defaultRenderer");
    expect(await readConfig()).toContain("defaultRenderer");
  });

  test("--dry-run does not create/modify the file", async () => {
    const result = await run(
      config({
        subcommand: "set",
        key: "defaultRenderer",
        value: "json",
        configPath: configPath(),
        dryRun: true,
      }),
    );
    expect(result.dryRun).toBe(true);
    expect(existsSync(configPath())).toBe(false);
  });

  test("schema-violating value is rejected, file untouched", async () => {
    await seed("defaultRenderer: json\n");
    const before = await readConfig();
    const result = await exit(
      config({
        subcommand: "set",
        key: "telemetry.enabled",
        value: "notbool",
        type: "string",
        configPath: configPath(),
      }),
    );
    expect(Exit.isFailure(result)).toBe(true);
    if (Exit.isFailure(result)) expect(result.cause.toString()).toContain("LandofileWriteValidationError");
    expect(await readConfig()).toBe(before);
  });

  test.each([
    { mode: "write", previous: "before", dryRun: false, changed: true, saved: "quiet-canary" },
    { mode: "dry run", previous: "before", dryRun: true, changed: true, saved: "before" },
    { mode: "no-op", previous: "quiet-canary", dryRun: false, changed: false, saved: "quiet-canary" },
  ])("a $mode reports the file-sourced mapping without exposing its contents", async (testCase) => {
    const { previous, dryRun, changed, saved } = testCase;
    await seed(`serviceDefaults:\n  environment:\n    TEAM: ${previous}\n`);
    const result = await run(
      config({
        subcommand: "set",
        key: "serviceDefaults.environment",
        value: "TEAM: quiet-canary",
        type: "yaml",
        redactValue: true,
        dryRun,
        configPath: configPath(),
      }),
    );
    expect(result).toMatchObject({
      subcommand: "set",
      key: "serviceDefaults.environment",
      configPath: configPath(),
      changed,
      dryRun,
      affectedPaths: changed ? ["serviceDefaults.environment"] : [],
    });
    expect(result).not.toHaveProperty("value");
    expect(Bun.YAML.parse(await readConfig())).toEqual({ serviceDefaults: { environment: { TEAM: saved } } });
  });

  test.each([
    { key: "defaultRenderer", value: "quiet-canary", type: "string" },
    { key: "router", value: "quiet-canary: true", type: "yaml" },
    { key: "serviceDefaults.environment", value: '"quiet-canary has whitespace": true', type: "yaml" },
  ] as const)(
    "a refusal for file-sourced $key does not expose its contents",
    async ({ key, value, type }) => {
      const before = "defaultRenderer: json\n";
      await seed(before);
      const result = await run(
        Effect.result(
          config({ subcommand: "set", key, value, type, redactValue: true, configPath: configPath() }),
        ),
      );
      expect(result).toMatchObject({
        _tag: "Failure",
        failure: { _tag: "LandofileWriteValidationError", path: key, file: configPath() },
      });
      expect(JSON.stringify(result)).not.toContain("quiet-canary");
      expect(await readConfig()).toBe(before);
    },
  );

  test("array values written by set can be validated by the global config reader", async () => {
    await run(
      config({
        subcommand: "set",
        key: "outboundProxy.noProxy",
        value: '["a.com","b.com"]',
        type: "json",
        configPath: configPath(),
      }),
    );
    const result = await run(config({ subcommand: "validate", configPath: configPath() }));
    expect(result.subcommand === "validate" && result.valid).toBe(true);
    expect(await readConfig()).toContain("- a.com");
  });

  test("serializer rejections fail as LandofileWriteValidationError, file untouched", async () => {
    await seed("defaultRenderer: json\n");
    const before = await readConfig();
    const result = await exit(
      config({
        subcommand: "set",
        key: "pluginConfig.badPlugin",
        value: '{"bad key":"x"}',
        type: "json",
        configPath: configPath(),
      }),
    );
    expect(Exit.isFailure(result)).toBe(true);
    if (Exit.isFailure(result)) expect(result.cause.toString()).toContain("LandofileWriteValidationError");
    expect(await readConfig()).toBe(before);
  });
});

describe("meta config agentEnv wildcard rejection (S2)", () => {
  test("set of a wildcard allow name fails with sourced write issues, file untouched", async () => {
    await seed("defaultRenderer: json\n");
    const before = await readConfig();
    const result = await exit(
      config({
        subcommand: "set",
        key: "agentEnv.allow",
        value: '["CLAUDE_*"]',
        type: "json",
        configPath: configPath(),
      }),
    );
    expect(Exit.isFailure(result)).toBe(true);
    if (Exit.isFailure(result)) {
      const text = result.cause.toString();
      expect(text).toContain("LandofileWriteValidationError");
      expect(writeErrorIssues(result)).toContain("agentEnv");
    }
    expect(await readConfig()).toBe(before);
  });

  test("set of an exact allow name succeeds", async () => {
    const result = await run(
      config({
        subcommand: "set",
        key: "agentEnv.allow",
        value: '["FOO_TOKEN"]',
        type: "json",
        configPath: configPath(),
      }),
    );
    expect(result.changed).toBe(true);
    expect(await readConfig()).toContain("FOO_TOKEN");
  });

  test("validate rejects a hand-written wildcard deny name with ConfigError", async () => {
    await seed("agentEnv:\n  deny:\n    - BAD*\n");
    const result = await exit(config({ subcommand: "validate", configPath: configPath() }));
    expect(Exit.isFailure(result)).toBe(true);
    if (Exit.isFailure(result)) expect(result.cause.toString()).toContain("ConfigError");
  });
});

describe("meta config unset", () => {
  test("removes a key", async () => {
    await run(config({ subcommand: "set", key: "defaultRenderer", value: "json", configPath: configPath() }));
    const result = await run(
      config({ subcommand: "unset", key: "defaultRenderer", configPath: configPath() }),
    );
    expect(result.changed).toBe(true);
    expect(await readConfig()).not.toContain("defaultRenderer");
  });

  test("unsets a key despite a pre-existing wildcard agentEnv entry", async () => {
    // Given
    await seed("agentEnv:\n  allow:\n    - CLAUDE_*\n  deny:\n    - CI\ndefaultRenderer: json\n");
    // When
    const result = await run(
      config({ subcommand: "unset", key: "defaultRenderer", configPath: configPath() }),
    );
    // Then
    expect(result.changed).toBe(true);
    expect(await readConfig()).toBe("agentEnv:\n  allow:\n    - CLAUDE_*\n  deny:\n    - CI\n");
  });

  test("--path is honored when no positional key is given", async () => {
    await run(config({ subcommand: "set", key: "defaultRenderer", value: "json", configPath: configPath() }));
    const result = await run(
      config({ subcommand: "unset", path: "defaultRenderer", configPath: configPath() }),
    );
    expect(result.changed).toBe(true);
    expect(await readConfig()).not.toContain("defaultRenderer");
  });
});

describe("meta config validate", () => {
  test("valid config returns valid:true", async () => {
    await seed("defaultRenderer: json\n");
    const result = await run(config({ subcommand: "validate", configPath: configPath() }));
    expect(result.subcommand === "validate" && result.valid).toBe(true);
  });

  test("invalid config fails with issues", async () => {
    // Given a file with one wrongly typed key.
    await seed("telemetry:\n  enabled: notbool\n");
    // When it is validated.
    const result = await exit(config({ subcommand: "validate", configPath: configPath() }));
    // Then the failure names the key and read-only repair commands, not a retried write.
    expect(Exit.isFailure(result)).toBe(true);
    if (!Exit.isFailure(result)) return;
    const failure = Cause.findErrorOption(result.cause);
    expect(Option.isSome(failure)).toBe(true);
    if (!Option.isSome(failure)) return;
    expect(failure.value).toMatchObject({
      _tag: "ConfigError",
      issues: [{ path: ["telemetry", "enabled"] }],
      remediation: expect.stringContaining("lando config unset <key>"),
    });
    expect(failure.value.message).not.toContain("resulting config");
  });
});

describe("meta config edit via injected editor seam", () => {
  const runner =
    (transform: (content: string) => string): EditorRunner =>
    async ({ content }) => ({ kind: "edited", content: transform(content) });

  test("saves an edited valid config", async () => {
    await seed("defaultRenderer: json\n");
    const result = await run(
      config({
        subcommand: "edit",
        configPath: configPath(),
        editorRunner: runner((c) => `${c}defaultProvider: null\n`),
      }),
    );
    expect(result.changed).toBe(true);
    expect(await readConfig()).toContain("defaultProvider");
  });

  test("rejects an invalid edit, file untouched", async () => {
    await seed("defaultRenderer: json\n");
    const before = await readConfig();
    const result = await exit(
      config({
        subcommand: "edit",
        configPath: configPath(),
        editorRunner: runner(() => "telemetry:\n  enabled: notbool\n"),
      }),
    );
    expect(Exit.isFailure(result)).toBe(true);
    expect(await readConfig()).toBe(before);
  });

  const recoveryDir = () => join(dir, "data", "config-recovery");
  const recoveredBuffers = async () => {
    const names = await readdir(recoveryDir()).catch(() => []);
    return Promise.all(
      names.map(async (name) => ({
        name,
        mode: (await lstat(join(recoveryDir(), name))).mode & 0o777,
        content: await readFile(join(recoveryDir(), name), "utf8"),
      })),
    );
  };
  const editDuringChange = (verb: "set" | "unset", buffer: (content: string) => string, dryRun = false) =>
    config({
      subcommand: "edit",
      configPath: configPath(),
      dryRun,
      editorRunner: async ({ content }) => {
        const change = await run(
          config({ subcommand: verb, key: "defaultRenderer", value: "plain", configPath: configPath() }),
        );
        expect(change.changed).toBe(true);
        return { kind: "edited", content: buffer(content) };
      },
    });

  test.each([
    ["set", "defaultRenderer: plain\nlogLevel: debug\ndefaultProvider: null\n"],
    ["unset", "logLevel: debug\ndefaultProvider: null\n"],
  ] as const)("merges a buffer with a separate change made by config %s", async (verb, merged) => {
    await seed("defaultRenderer: json\nlogLevel: debug\n");
    const result = await run(editDuringChange(verb, (content) => `${content}defaultProvider: null\n`));
    expect(result).toMatchObject({ subcommand: "edit", changed: true, merged: true, dryRun: false });
    expect(await readConfig()).toBe(merged);
    expect(await recoveredBuffers()).toEqual([]);
  });

  test("keeps an overlapping buffer in a recovery file and leaves the other change", async () => {
    const buffer = "defaultRenderer: json\ndefaultProvider: null\n";
    const result = await run(editDuringChange("set", () => buffer).pipe(Effect.result));
    const kept = await recoveredBuffers();
    expect(kept).toEqual([{ name: expect.stringMatching(/-config\.yml$/u), mode: 0o600, content: buffer }]);
    const recoveryFile = join(recoveryDir(), kept[0]?.name ?? "");
    expect(result).toMatchObject({
      _tag: "Failure",
      failure: {
        _tag: "ConfigWriteConflictError",
        recoveryFile,
        message:
          "Your edits overlap changes made to the global config while the editor was open, so nothing was saved.",
        remediation: `Your edits are saved at ${recoveryFile}. Run \`lando config edit\` again and apply them to the current file.`,
      },
    });
    expect(await readConfig()).toBe("defaultRenderer: plain\n");
  });

  test("keeps the buffer when the other save left config.yml unparseable", async () => {
    // Roots come from config.yml and the environment here, so the broken save can't name the data root.
    const env = { XDG_DATA_HOME: join(dir, "xdg"), HOME: dir };
    const recovery = join(dir, "xdg", "lando", "config-recovery");
    await seed("defaultRenderer: json\n");
    const broken = "defaultRenderer: [json\n";
    const buffer = "defaultRenderer: plain\n";
    const result = await Effect.runPromise(
      config({
        subcommand: "edit",
        configPath: configPath(),
        editorRunner: async () => {
          await writeFile(configPath(), broken);
          return { kind: "edited", content: buffer };
        },
      }).pipe(
        Effect.result,
        Effect.provideService(GlobalConfigSources, {
          env,
          sources: { user: true, env: true },
          rootOverrides: { userConfRoot: dir },
        }),
      ),
    );
    const names = await readdir(recovery);
    expect(names).toEqual([expect.stringMatching(/-config\.yml$/u)]);
    expect(await readFile(join(recovery, names[0] ?? ""), "utf8")).toBe(buffer);
    expect(result).toMatchObject({
      _tag: "Failure",
      failure: { _tag: "ConfigWriteConflictError", recoveryFile: join(recovery, names[0] ?? "") },
    });
    expect(await readConfig()).toBe(broken);
  });

  test("keeps the buffer when a clean line merge produces a duplicate key", async () => {
    await seed("defaultRenderer: json\nlogLevel: warn\n");
    const external = "defaultRenderer: json\nlogLevel: warn\ncolor: never\n";
    const buffer = "color: always\ndefaultRenderer: json\nlogLevel: warn\n";
    const result = await run(
      config({
        subcommand: "edit",
        configPath: configPath(),
        editorRunner: async () => {
          await writeFile(configPath(), external);
          return { kind: "edited", content: buffer };
        },
      }).pipe(Effect.result),
    );
    const kept = await recoveredBuffers();
    expect(kept).toEqual([{ name: expect.stringMatching(/-config\.yml$/u), mode: 0o600, content: buffer }]);
    expect(result).toMatchObject({
      _tag: "Failure",
      failure: {
        _tag: "ConfigWriteConflictError",
        recoveryFile: join(recoveryDir(), kept[0]?.name ?? ""),
        message: expect.stringContaining("combine into an invalid file"),
      },
    });
    expect(await readConfig()).toBe(external);
  });

  test("a dry run reports the merge and writes nothing", async () => {
    await seed("defaultRenderer: json\nlogLevel: debug\n");
    const result = await run(editDuringChange("set", (content) => `${content}defaultProvider: null\n`, true));
    expect(result).toMatchObject({ subcommand: "edit", changed: true, merged: true, dryRun: true });
    expect(await readConfig()).toBe("defaultRenderer: plain\nlogLevel: debug\n");
    expect(await recoveredBuffers()).toEqual([]);
  });
});

describe("meta config symlinked config.yml", () => {
  test("set and edit refuse to replace the link", async () => {
    const target = join(dir, "dotfiles.yml");
    await writeFile(target, "defaultRenderer: json\n");
    await symlink(target, configPath());
    const set = await run(
      Effect.result(
        config({ subcommand: "set", key: "defaultRenderer", value: "plain", configPath: configPath() }),
      ),
    );
    const edit = await run(
      Effect.result(
        config({
          subcommand: "edit",
          configPath: configPath(),
          editorRunner: async () => {
            throw new Error("The editor must not open on a symlinked config.yml.");
          },
        }),
      ),
    );
    for (const [outcome, verb] of [
      [set, "set"],
      [edit, "edit"],
    ] as const)
      expect(outcome).toMatchObject({
        _tag: "Failure",
        failure: {
          _tag: "NotImplementedError",
          message: `\`lando config ${verb}\` does not write through the symbolic link at ${configPath()}.`,
        },
      });
    expect((await lstat(configPath())).isSymbolicLink()).toBe(true);
    expect(await readFile(target, "utf8")).toBe("defaultRenderer: json\n");
  });
});

describe("meta config writer lock", () => {
  test.each(["set", "unset"] as const)(
    "config %s reads the file after the lock holder releases",
    async (verb) => {
      await seed("defaultRenderer: json\n");
      const afterHolder = "defaultRenderer: json\nlogLevel: debug\n";
      const held = Promise.withResolvers<void>();
      const waiting = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const owner = Effect.runPromise(
        PrivateFileAccessService.pipe(
          Effect.flatMap((access) =>
            withAdvisoryLockUsing(access)(
              configPath(),
              "test-holder",
              Effect.promise(async () => {
                held.resolve();
                await release.promise;
                await writeFile(configPath(), afterHolder);
              }),
            ),
          ),
          Effect.provide(PrivateFileAccessService.layer),
        ),
      );
      let queued: Promise<{ readonly changed?: boolean }> | undefined;
      try {
        await Promise.race([held.promise, owner]);
        queued = run(
          Effect.gen(function* () {
            const events = yield* EventService;
            return yield* config({
              subcommand: verb,
              key: "defaultRenderer",
              value: "plain",
              configPath: configPath(),
            }).pipe(
              Effect.provideService(EventService, {
                ...events,
                publish: (event) =>
                  events.publish(event).pipe(
                    Effect.tap(() =>
                      Effect.sync(() => {
                        if (event._tag === "lock.wait") waiting.resolve();
                      }),
                    ),
                  ),
              }),
            );
          }).pipe(Effect.provide(Events.layerRuntime)),
        );
        await Promise.race([
          waiting.promise,
          queued.then(() => {
            throw new Error("The config writer completed before the lock holder released.");
          }),
        ]);
      } finally {
        release.resolve();
        await owner;
        await queued;
      }
      expect((await queued)?.changed).toBe(true);
      expect(await readConfig()).toBe(
        verb === "set" ? "defaultRenderer: plain\nlogLevel: debug\n" : "logLevel: debug\n",
      );
    },
  );
});

describe("meta config hostEvents hand-edit", () => {
  test.each(["policycanary", "services"])(
    "a file-sourced mapping does not disclose the propagated %s key",
    async (field) => {
      const source = "serviceDefaults:\n  labels: &base {}\n<<: *base\n";
      await seed(source);
      const options = {
        subcommand: "set",
        key: "serviceDefaults.labels",
        configPath: configPath(),
        type: "json",
        value: JSON.stringify({ [field]: "valuecanary" }),
      } as const;
      const positional = await run(Effect.result(config(options)));
      const result = await run(Effect.result(config({ ...options, redactValue: true })));

      expect(positional).toMatchObject({ _tag: "Failure", failure: { issues: [{ path: [field] }] } });
      expect(result).toMatchObject({
        _tag: "Failure",
        failure: { issues: [{ path: ["serviceDefaults", "labels"] }] },
      });
      expect(JSON.stringify(result)).not.toContain(field);
      expect(JSON.stringify(result)).not.toContain("valuecanary");
      expect(await readConfig()).toBe(source);
    },
  );

  test.each(["set", "unset"] as const)(
    "%s permits an unrelated write when existing hostEvents are invalid",
    async (subcommand) => {
      // Given
      const before = "defaultRenderer: json\nhostEvents:\n  pre-start:\n    - echo container\n";
      await seed(before);
      // When
      const result = await exit(
        config({ subcommand, key: "defaultRenderer", value: "plain", configPath: configPath() }),
      );
      // Then
      expect(Exit.isSuccess(result)).toBe(true);
      expect(await readConfig()).toBe(
        subcommand === "set"
          ? before.replace("json", "plain")
          : before.replace("defaultRenderer: json\n", ""),
      );
    },
  );

  test("rejects set of hostEvents and any nested path", async () => {
    await seed("defaultRenderer: json\n");
    const before = await readConfig();
    for (const key of ["hostEvents", "hostEvents.pre-start", "hostEvents.pre-start[0]"]) {
      const result = await exit(
        config({
          subcommand: "set",
          key,
          value: "echo host",
          configPath: configPath(),
        }),
      );
      expect(Exit.isFailure(result)).toBe(true);
      if (Exit.isFailure(result)) {
        const text = result.cause.toString();
        expect(text).toContain("LandofileWriteValidationError");
        expect(text).toContain("config edit");
      }
    }
    expect(await readConfig()).toBe(before);
  });

  test("validate rejects a container step in pre-start", async () => {
    await seed("hostEvents:\n  pre-start:\n    - echo container\n");
    const result = await exit(config({ subcommand: "validate", configPath: configPath() }));
    expect(Exit.isFailure(result)).toBe(true);
    expect(writeErrorIssues(result)).toContain("config.yml hostEvents.pre-start[0]");
  });

  test("validate rejects command: start", async () => {
    await seed("hostEvents:\n  post-start:\n    - lando: start\n");
    const result = await exit(config({ subcommand: "validate", configPath: configPath() }));
    expect(Exit.isFailure(result)).toBe(true);
    expect(writeErrorIssues(result)).toContain("app:start");
  });

  test("edit rejects a container step in pre-start and leaves the file untouched", async () => {
    await seed("defaultRenderer: json\n");
    const before = await readConfig();
    const result = await exit(
      config({
        subcommand: "edit",
        configPath: configPath(),
        editorRunner: async () => ({
          kind: "edited",
          content: "hostEvents:\n  pre-start:\n    - echo container\n",
        }),
      }),
    );
    expect(Exit.isFailure(result)).toBe(true);
    expect(writeErrorIssues(result)).toContain("config.yml hostEvents.pre-start[0]");
    expect(await readConfig()).toBe(before);
  });

  test("edit rejects command: start and leaves the file untouched", async () => {
    await seed("defaultRenderer: json\n");
    const before = await readConfig();
    const result = await exit(
      config({
        subcommand: "edit",
        configPath: configPath(),
        editorRunner: async () => ({
          kind: "edited",
          content: "hostEvents:\n  post-start:\n    - lando: start\n",
        }),
      }),
    );
    expect(Exit.isFailure(result)).toBe(true);
    expect(writeErrorIssues(result)).toContain("app:start");
    expect(await readConfig()).toBe(before);
  });

  test("rejects unset of hostEvents", async () => {
    await seed('hostEvents:\n  pre-start:\n    - cmd: echo host\n      service: ":host"\n');
    const before = await readConfig();
    const result = await exit(
      config({ subcommand: "unset", key: "hostEvents.pre-start", configPath: configPath() }),
    );
    expect(Exit.isFailure(result)).toBe(true);
    if (Exit.isFailure(result)) expect(result.cause.toString()).toContain("config edit");
    expect(await readConfig()).toBe(before);
  });
});
