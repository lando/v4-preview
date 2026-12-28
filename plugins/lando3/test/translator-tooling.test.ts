import { describe, expect, test } from "bun:test";
import {
  LEGACY_TAGGED,
  type LegacyTagged,
  decodeLandofileLayer,
  isPlainRecord,
  mergeLandofiles,
} from "@lando/sdk/landofile";
import {
  LandofileAuthoringFragment,
  LandofileAuthoringFragmentNative,
  classifyAuthoringSource,
} from "@lando/sdk/schema";
import { createRedactor } from "@lando/sdk/secrets";
import { Effect, Schema } from "effect";
import { lowerLegacyTag } from "../src/legacy-tags.ts";
import { document, documentSet, fakeDecomposers } from "./fixtures/fake-decomposers.ts";
import { makeTestTranslator as makeLando3ConfigTranslator } from "./fixtures/test-ports.ts";

const translateFiles = (files: ReadonlyArray<readonly [string, string]>) => {
  const translator = makeLando3ConfigTranslator({
    decomposers: fakeDecomposers().decomposers,
    redactor: createRedactor("secrets"),
  });
  return Effect.runPromise(
    translator.translate(documentSet(files.map(([path, text]) => document(path, text)))),
  );
};
const translate = (text: string) => translateFiles([[".lando.yml", text]]);
const summary = (result: Awaited<ReturnType<typeof translate>>) =>
  result.diagnostics.map(({ kind, keyPath }) => `${kind} ${keyPath.join(".")}`);
const fragment = (result: Awaited<ReturnType<typeof translate>>) => {
  const [output] = result.outputs;
  if (output === undefined) throw new Error("expected one output");
  Schema.decodeUnknownSync(LandofileAuthoringFragment)(output.fragment, { onExcessProperty: "error" });
  if (!isPlainRecord(output.fragment)) throw new Error("expected a mapping fragment");
  return output.fragment;
};
/** The written key order of one task's flags; `toEqual` on the mapping alone ignores order. */
const flagOrder = (output: unknown, task: string): ReadonlyArray<string> => {
  const tooling = isPlainRecord(output) ? output.tooling : undefined;
  const entry = isPlainRecord(tooling) ? tooling[task] : undefined;
  const flags = isPlainRecord(entry) ? entry.flags : undefined;
  if (!isPlainRecord(flags)) throw new Error(`expected flags for ${task}`);
  return Object.keys(flags);
};
/** Translate a base file and a `.lando.local.yml` overlay, each as its own Lando 3 layer. */
const translateLayers = (base: string, local: string) =>
  Effect.runPromise(
    makeLando3ConfigTranslator({
      decomposers: fakeDecomposers().decomposers,
      redactor: createRedactor("secrets"),
    }).translate(
      documentSet([
        document(".lando.yml", base),
        { ...document(".lando.local.yml", local), layerId: "local" },
      ]),
    ),
  );
/** The order Lando 4 asks in: the flag order of the written layers merged as the loader merges them. */
const askingOrder = (result: Awaited<ReturnType<typeof translate>>, task: string): ReadonlyArray<string> =>
  flagOrder(
    mergeLandofiles(
      result.outputs.map(({ fragment: output }) =>
        Effect.runSync(
          decodeLandofileLayer(
            "fragment.yml",
            Schema.encodeSync(LandofileAuthoringFragmentNative)(
              Schema.decodeUnknownSync(LandofileAuthoringFragment)(output),
            ),
          ),
        ),
      ),
    ),
    task,
  );
test("locates a legacy non-forwarded option and an unusable task description", async () => {
  const result = await translate(
    "tooling:\n  php:\n    cmd: php\n    description: [not, text]\n    options:\n      format: {passthrough: false}\n",
  );
  expect(
    result.diagnostics.filter(({ keyPath }) => keyPath.length > 3 || keyPath[2] === "description"),
  ).toEqual([
    expect.objectContaining({
      kind: "dropped",
      keyPath: ["tooling", "php", "description"],
      span: expect.objectContaining({ start: expect.objectContaining({ line: 4 }) }),
    }),
    expect.objectContaining({
      kind: "needs-review",
      keyPath: ["tooling", "php", "options", "format", "passthrough"],
      span: expect.objectContaining({ start: expect.objectContaining({ line: 6 }) }),
    }),
  ]);
});

const deployOptions = (...options: ReadonlyArray<string>) =>
  ["tooling:", "  deploy:", "    service: web", "    cmd: /app/deploy.sh", "    options:"]
    .concat(options.map((option) => `      ${option}`))
    .join("\n");
const section = (result: Awaited<ReturnType<typeof translate>>, key: string): unknown =>
  result.outputs
    .map(({ fragment: output }): unknown => {
      const value: unknown = output;
      return isPlainRecord(value) ? value[key] : undefined;
    })
    .find((value) => value !== undefined);
const span = { start: { line: 1, column: 1, offset: 0 }, end: { line: 1, column: 2, offset: 1 } };
const makeLegacyTagged = (tag: string, value: unknown, at: typeof span): LegacyTagged => ({
  [LEGACY_TAGGED]: true,
  tag,
  value,
  span: at,
});

describe("tooling", () => {
  test("lowers commands, lists, and multi-service entries to tasks and ordered cmds", async () => {
    // Given / When
    const result = await translate(
      [
        "services: {appserver: {type: 'php:8.3'}, node: {type: 'node:22'}}",
        "tooling:",
        "  git: {service: appserver}",
        "  drush: {service: appserver, description: Run drush, cmd: drush --root=/app/web}",
        "  test: {service: appserver, cmd: [php -v, php -m]}",
        "  install:",
        "    cmd:",
        "      - appserver: composer install",
        "      - node: pnpm install",
        "  iamroot: {service: appserver, cmd: id, user: root, dir: /tmp, env: {TIMEOUT: 600, LANDO_X: y}}",
        "  xdebug-off: disabled",
        "  php: false",
      ].join("\n"),
    );
    // Then
    expect(fragment(result).tooling).toEqual({
      git: { service: "appserver", cmd: "git", wrapper: true },
      drush: { service: "appserver", description: "Run drush", cmd: "drush --root=/app/web", wrapper: true },
      test: { service: "appserver", cmds: ["php -v", "php -m"] },
      install: {
        cmds: [
          { cmd: "composer install", service: "appserver" },
          { cmd: "pnpm install", service: "node" },
        ],
      },
      iamroot: {
        service: "appserver",
        cmd: "id",
        dir: "/tmp",
        env: { TIMEOUT: 600 },
        user: "root",
        wrapper: true,
      },
      "xdebug-off": false,
      php: false,
    });
    expect(summary(result)).toEqual([
      "generated tooling.git",
      "generated tooling.git",
      "generated tooling.drush",
      "needs-review tooling.test.cmd",
      "needs-review tooling.install.cmd",
      "generated tooling.iamroot",
      "rewritten tooling.iamroot.user",
      "dropped tooling.iamroot.env.LANDO_X",
      "rewritten tooling.xdebug-off",
    ]);
  });

  test.each(["disabled", "echo hi", "true", "42", "null", "[]"])(
    "keeps non-mapping legacy task %s disabled instead of turning it into a command",
    async (value) => {
      // Given
      const text = `name: legacy\ntooling:\n  retired: ${value}\n`;
      // When
      const result = await translate(text);
      // Then
      expect(fragment(result).tooling).toEqual({ retired: false });
      expect(summary(result)).toContain("rewritten tooling.retired");
    },
  );

  test("lowers options and positionals to flags and args", async () => {
    // Given / When
    const result = await translate(
      [
        "services: {appserver: {type: 'php:8.3'}}",
        "tooling:",
        "  word:",
        "    service: appserver",
        "    cmd: /app/word.sh",
        "    options:",
        "      word: {passthrough: true, alias: [w, x], describe: The word}",
        "      env: {choices: [dev, live], default: test, demandOption: true}",
        "      no-wipe: {boolean: true, default: 'no'}",
        "  'drupal-update <core> [module]':",
        "    service: appserver",
        "    cmd: composer update $2",
        "    positionals: {module: {describe: Module, default: views}}",
      ].join("\n"),
    );
    // Then
    expect(fragment(result).tooling).toEqual({
      word: {
        service: "appserver",
        cmd: "/app/word.sh",
        flags: {
          word: { alias: "w", description: "The word" },
          env: { choices: ["dev", "live"], required: true },
          "no-wipe": { boolean: true },
        },
      },
      "drupal-update": {
        service: "appserver",
        cmd: "composer update $2",
        args: {
          core: { order: 0, required: true },
          module: { order: 1, description: "Module", default: "views" },
        },
      },
    });
    expect(summary(result)).toEqual([
      "needs-review tooling.word.options",
      "dropped tooling.word.options.word.alias.1",
      "dropped tooling.word.options.env.default",
      "dropped tooling.word.options.no-wipe.default",
      "needs-review tooling.drupal-update <core> [module]",
      "needs-review tooling.drupal-update <core> [module].cmd",
    ]);
  });

  test("lowers interactive questions to prompts on the flags they ask for", async () => {
    // Given / When
    const result = await translate(
      [
        "tooling:",
        "  deploy:",
        "    service: web",
        "    cmd: /app/deploy.sh",
        "    options:",
        "      word:",
        "        passthrough: true",
        "        describe: Print what the word is",
        "        interactive: {type: input, message: What is the word?, default: bird, weight: 600}",
        "      environment:",
        "        interactive:",
        "          type: list",
        "          message: Choose an environment",
        "          choices: [dev, {name: Testing, value: test}, live]",
        "          default: test",
        "      wipe: {interactive: {type: confirm, message: Wipe first?, default: false}}",
        "      secret: {interactive: {type: password, message: Deploy secret?, default: hunter2}}",
        "      api-token: {interactive: {message: API token?, default: abc}}",
        "      max-tokens: {interactive: {message: How long?, default: unlimited}}",
        "      session-tokens: {interactive: {message: Which sessions?}}",
        "      count: {interactive: {type: number, message: How many?}}",
        "      plain: {interactive: {type: input}}",
      ].join("\n"),
    );
    // Then
    expect(fragment(result).tooling).toEqual({
      deploy: {
        service: "web",
        cmd: "/app/deploy.sh",
        flags: {
          word: {
            description: "Print what the word is",
            default: "bird",
            prompt: { message: "What is the word?" },
          },
          environment: {
            choices: ["dev", "test", "live"],
            default: "test",
            prompt: { message: "Choose an environment" },
          },
          wipe: { boolean: true, default: false, prompt: { message: "Wipe first?" } },
          secret: { sensitive: true, prompt: { message: "Deploy secret?" } },
          "api-token": { sensitive: true, prompt: { message: "API token?" } },
          "max-tokens": { default: "unlimited", prompt: { message: "How long?" } },
          "session-tokens": { sensitive: true, prompt: { message: "Which sessions?" } },
          count: { prompt: { message: "How many?" } },
          plain: { prompt: { message: "plain" } },
        },
      },
    });
    expect(summary(result)).toEqual([
      "needs-review tooling.deploy.options",
      "needs-review tooling.deploy.options.environment.interactive.choices",
      "dropped tooling.deploy.options.secret.interactive.default",
      "dropped tooling.deploy.options.api-token.interactive.default",
      "needs-review tooling.deploy.options.count.interactive.type",
      "generated tooling.deploy.options.plain.interactive",
    ]);
  });

  test("drops the default and choices of an input that Lando 4 protects for its name", async () => {
    const result = await translate(
      [
        "tooling:",
        "  ask [secret]:",
        "    service: web",
        "    cmd: ask",
        "    options:",
        "      password: {default: hunter2}",
        "      api-key: {choices: [a, b]}",
        "      token: {boolean: true, default: false, interactive: {type: confirm, message: Use it?, default: true}}",
        "    positionals: {secret: {default: hunter2}}",
      ].join("\n"),
    );
    expect(fragment(result).tooling).toMatchObject({
      ask: {
        flags: { password: {}, "api-key": {}, token: { boolean: true, prompt: { message: "Use it?" } } },
        args: { secret: { order: 0 } },
      },
    });
    expect(JSON.stringify(fragment(result))).not.toMatch(/hunter2|default|choices/u);
    expect(summary(result).filter((line) => !line.startsWith("needs-review"))).toEqual([
      "dropped tooling.ask [secret].options.password.default",
      "dropped tooling.ask [secret].options.api-key.choices",
      "dropped tooling.ask [secret].options.token.default",
      "dropped tooling.ask [secret].options.token.interactive.default",
      "dropped tooling.ask [secret].positionals.secret.default",
    ]);
  });

  test("keeps the question of an option whose default is false or null, which Lando 3 still asked", async () => {
    // Given: Lando 3 asked while the option's value, default included, was null, undefined, or false.
    const result = await translate(
      [
        "tooling:",
        "  deploy:",
        "    service: web",
        "    cmd: /app/deploy.sh",
        "    options:",
        "      wipe: {boolean: true, default: false, interactive: {type: confirm, message: Wipe first?}}",
        "      note: {default: null, interactive: {message: Any note?}}",
        "      count: {default: 0, interactive: {message: How many?}}",
      ].join("\n"),
    );
    // Then
    const flags = (fragment(result).tooling as { deploy: { flags: Record<string, Record<string, unknown>> } })
      .deploy.flags;
    expect(flags.wipe?.prompt).toEqual({ message: "Wipe first?" });
    expect(flags.note?.prompt).toEqual({ message: "Any note?" });
    expect(flags.count?.prompt).toBeUndefined();
    expect(summary(result)).toContain("dropped tooling.deploy.options.count.interactive");
    expect(summary(result)).not.toContain("dropped tooling.deploy.options.wipe.interactive");
    expect(summary(result)).not.toContain("dropped tooling.deploy.options.note.interactive");
  });

  test("the question's default is what Enter gives when Lando 3 asked despite a false option default", async () => {
    // Given: Lando 3 asked (the option's value was false) and Enter took the question's default.
    const result = await translate(
      [
        "tooling:",
        "  deploy:",
        "    service: web",
        "    cmd: /app/deploy.sh",
        "    options:",
        "      backup: {boolean: true, default: false, interactive: {type: confirm, message: Back up first?, default: true}}",
        "      note: {default: null, interactive: {message: Any note?, default: none}}",
      ].join("\n"),
    );
    // Then: the flag default, which Enter and a run without a terminal both use, is the question's.
    expect(fragment(result).tooling).toMatchObject({
      deploy: {
        flags: {
          backup: { boolean: true, default: true, prompt: { message: "Back up first?" } },
          note: { default: "none", prompt: { message: "Any note?" } },
        },
      },
    });
    expect(summary(result)).toContain("rewritten tooling.deploy.options.backup.interactive.default");
    expect(summary(result)).not.toContain("dropped tooling.deploy.options.backup.interactive.default");
  });

  test("writes flags in the order Lando 3 asked them, so Lando 4 asks in that order too", async () => {
    // Given: Lando 3 asked in ascending weight (unset is 0), in declaration order among equal weights.
    const result = await translate(
      [
        "tooling:",
        "  deploy:",
        "    service: web",
        "    cmd: /app/deploy.sh",
        "    options:",
        "      word: {interactive: {message: Word?, weight: 600}}",
        "      zone: {interactive: {message: Zone?, weight: -5}}",
        "      quiet: {boolean: true}",
        "      beta: {interactive: {message: Beta?}}",
        "      alpha: {interactive: {message: Alpha?, weight: 600}}",
        "      never: {default: set, interactive: {message: Never asked, weight: -10}}",
      ].join("\n"),
    );
    // When / Then: a flag that does not ask, like `quiet` or the never-asked `never`, counts as 0.
    expect(flagOrder(result.outputs[0]?.fragment, "deploy")).toEqual([
      "zone",
      "quiet",
      "beta",
      "never",
      "word",
      "alpha",
    ]);
  });

  test("keeps the asking order in the base file when a local overlay changes a question", async () => {
    // Given
    const word = (message: string) => `word: {interactive: {message: ${message}, weight: 2}}`;
    const zone = "zone: {interactive: {message: Zone?, weight: 1}}";
    // When
    const result = await translateLayers(
      deployOptions(word("Word?"), zone),
      deployOptions(word("Which?"), zone),
    );
    // Then
    const layer = (id: string) => result.outputs.find(({ targetLayer }) => targetLayer === id)?.fragment;
    expect(flagOrder(layer("canonical"), "deploy")).toEqual(["zone", "word"]);
    expect(flagOrder(layer("local"), "deploy")).toEqual(["word"]);
    expect(askingOrder(result, "deploy")).toEqual(["zone", "word"]);
    expect(summary(result)).not.toContain("generated tooling.deploy.options");
  });

  test("asks a lower-weight question a local overlay adds before the base file's questions", async () => {
    // Given: Lando 3 merged the files, then asked first (-5), zone (1), word (2).
    const base = deployOptions(
      "word: {interactive: {message: Word?, weight: 2}}",
      "zone: {interactive: {message: Zone?, weight: 1}}",
    );
    const local = deployOptions("first: {interactive: {message: First?, weight: -5}}");
    // When
    const result = await translateLayers(base, local);
    // Then
    expect(askingOrder(result, "deploy")).toEqual(["first", "zone", "word"]);
    // The local file repeats every flag with !override, and says why.
    expect(
      result.diagnostics.find(
        ({ kind, sourceId, keyPath }) =>
          kind === "generated" &&
          sourceId === ".lando.local.yml" &&
          keyPath.join(".") === "tooling.deploy.options",
      ),
    ).toMatchObject({
      message:
        "The flags are written whole with !override, because the order of the lower files' flags cannot give the order Lando 3 asked its questions in. Later edits to these flags in a lower file no longer reach this task.",
      remediation:
        "Edit this task's flags in this file, or reorder them in the lower file and remove the override.",
    });
  });

  test("follows a local overlay that only reweights the base file's questions", async () => {
    // Given: the base asks word then zone; the overlay swaps their weights.
    const base = deployOptions(
      "word: {interactive: {message: Word?, weight: 1}}",
      "zone: {interactive: {message: Zone?, weight: 2}}",
    );
    const local = deployOptions(
      "word: {interactive: {message: Word?, weight: 3}}",
      "zone: {interactive: {message: Zone?, weight: 2}}",
    );
    // When
    const result = await translateLayers(base, local);
    // Then
    expect(askingOrder(result, "deploy")).toEqual(["zone", "word"]);
  });

  test("reports the parts of an interactive question Lando 4 does not ask", async () => {
    // Given / When
    const result = await translate(
      [
        "tooling:",
        "  ask:",
        "    service: web",
        "    cmd: /app/ask.sh",
        "    options:",
        "      never: {default: set, interactive: {type: input, message: Never asked}}",
        "      many: {interactive: {type: checkbox, message: Pick several, choices: [a, b]}}",
        "      empty: {interactive: true}",
        "      first: {interactive: {message: Asked second, weight: 2, when: answers.x}}",
        "      second: {interactive: {message: Asked first, weight: 1}}",
        "      fixed: {choices: [a, b], interactive: {type: list, message: Which?, choices: [a, c], default: c}}",
        "      loose: {interactive: {type: list, message: Which one?}}",
        "      flag: {boolean: true, interactive: {type: input, message: Sure?, default: 'yes'}}",
        "    positionals: {target: {interactive: {type: input, message: Where?}}}",
      ].join("\n"),
    );
    // Then
    expect(section(result, "tooling")).toEqual({
      ask: {
        service: "web",
        cmd: "/app/ask.sh",
        flags: {
          never: { default: "set" },
          many: {},
          empty: {},
          first: { prompt: { message: "Asked second" } },
          second: { prompt: { message: "Asked first" } },
          fixed: { choices: ["a", "b"], prompt: { message: "Which?" } },
          loose: { prompt: { message: "Which one?" } },
          flag: { boolean: true, prompt: { message: "Sure?" } },
        },
        args: { target: { order: 0 } },
      },
    });
    expect(summary(result)).toEqual([
      "needs-review tooling.ask.options",
      "dropped tooling.ask.options.never.interactive",
      "dropped tooling.ask.options.many.interactive.type",
      "dropped tooling.ask.options.empty.interactive",
      "dropped tooling.ask.options.first.interactive.when",
      "dropped tooling.ask.options.fixed.interactive.choices",
      "dropped tooling.ask.options.fixed.interactive.default",
      "dropped tooling.ask.options.loose.interactive.type",
      "needs-review tooling.ask.options.flag.interactive.type",
      "dropped tooling.ask.options.flag.interactive.default",
      "needs-review tooling.ask.positionals",
      "dropped tooling.ask.positionals.target.interactive",
    ]);
    expect(
      result.diagnostics.find(({ keyPath }) => keyPath.join(".") === "tooling.ask.options.never.interactive"),
    ).toMatchObject({
      message: "Lando 3 never asked this question, because the option's default always gave it a value.",
      remediation:
        "Add prompt.message to the flag in the generated Landofile to ask for the value in Lando 4.",
    });
  });

  test("reads the service from a declared option and renames a host option", async () => {
    // Given / When
    const result = await translate(
      [
        "tooling:",
        "  whoami: {cmd: whoami, service: ':service', options: {service: {default: appserver, alias: [s]}}}",
        "  what-host: {cmd: env, service: ':host', options: {host: {default: node}}}",
        "  broken: {cmd: env, service: ':missing'}",
      ].join("\n"),
    );
    // Then
    expect(section(result, "tooling")).toEqual({
      whoami: {
        cmd: "whoami",
        service: ":service",
        flags: { service: { alias: "s", default: "appserver" } },
      },
      "what-host": { cmd: "env", service: ":host-service", flags: { "host-service": { default: "node" } } },
    });
    expect(summary(result)).toEqual([
      "needs-review tooling.whoami.options",
      "needs-review tooling.what-host.service",
      "needs-review tooling.what-host.options",
      "unsupported tooling.broken.service",
    ]);
  });

  test("lowers selectors on command steps without targeting the host", async () => {
    const result = await translate(
      [
        "tooling:",
        "  mixed:",
        "    service: ':pick'",
        "    cmd: [{':host': echo hello}, {':pick': echo again}]",
        "    options: {host: {default: worker}, pick: {default: web}}",
        "  broken: {cmd: [{':missing': echo hello}]}",
      ].join("\n"),
    );
    expect(section(result, "tooling")).toEqual({
      mixed: {
        service: ":pick",
        cmds: [
          { service: ":host-service", cmd: "echo hello" },
          { service: ":pick", cmd: "echo again" },
        ],
        flags: { "host-service": { default: "worker" }, pick: { default: "web" } },
      },
    });
    expect(result.diagnostics).toContainEqual(expect.objectContaining({ kind: "unsupported" }));
  });

  test.each([
    "host: {default: worker}, host-service: {default: web}",
    "host-service: {default: web}, host: {default: worker}",
  ])("refuses conflicting service option names: %s", async (options) => {
    const result = await translate(
      `tooling:\n  broken: {cmd: [{':host': echo hello}], options: {${options}}}\n`,
    );
    expect(section(result, "tooling")).toBeUndefined();
    expect(result.diagnostics).toContainEqual(
      expect.objectContaining({
        kind: "unsupported",
        message: expect.stringMatching(/host.*host-service/u),
      }),
    );
  });

  test("reports a service option that Lando 3 also passed to the command", async () => {
    // Given / When
    const result = await translate(
      [
        "tooling:",
        "  whoami: {cmd: whoami, service: ':service', options: {service: {passthrough: true}, as: {passthrough: true}}}",
        "  what-host: {cmd: env, service: ':host', options: {host: {passthrough: true}}}",
      ].join("\n"),
    );
    // Then
    expect(section(result, "tooling")).toEqual({
      whoami: { cmd: "whoami", service: ":service", flags: { service: {}, as: {} } },
      "what-host": { cmd: "env", service: ":host-service", flags: { "host-service": {} } },
    });
    expect(summary(result)).toEqual([
      "needs-review tooling.whoami.options",
      "needs-review tooling.whoami.options.service.passthrough",
      "needs-review tooling.what-host.service",
      "needs-review tooling.what-host.options",
      "needs-review tooling.what-host.options.host.passthrough",
    ]);
    expect(result.diagnostics.map(({ remediation }) => remediation)).toEqual(
      expect.arrayContaining([
        expect.stringContaining("--service={{ flags.service }}"),
        expect.stringContaining('--host={{ flags["host-service"] }}'),
      ]),
    );
  });

  test("diagnoses level, usage, examples, interactive, and background exactly once across layers", async () => {
    // Given / When
    const result = await translateFiles([
      [
        ".lando.base.yml",
        [
          "plugins: {'@lando/php': ^1}",
          "keys: [id_rsa]",
          "tooling:",
          "  bg: {service: node, cmd: sleep infinity &, level: engine, usage: $0 bg, examples: [$0 bg], interactive: true}",
        ].join("\n"),
      ],
      [".lando.yml", "name: app\nservices: {node: {type: 'node:22'}}\n"],
    ]);
    // Then
    expect(summary(result)).toEqual([
      "dropped plugins",
      "dropped keys",
      "generated tooling.bg",
      "dropped tooling.bg.cmd",
      "dropped tooling.bg.level",
      "dropped tooling.bg.usage",
      "dropped tooling.bg.examples",
      "dropped tooling.bg.interactive",
    ]);
    const merged = section(result, "tooling");
    expect(merged).toEqual({ bg: { service: "node", cmd: "sleep infinity", wrapper: true } });
  });

  test("keeps shell text literal under Lando 4 expression syntax", async () => {
    // Given / When
    const result = await translate(
      [
        "tooling:",
        "  fmt: {service: web, cmd: \"docker inspect -f '{{.Id}}' ${NAME} $HOME ${1}\"}",
        "  dflt: {service: web, cmd: 'echo ${1:-core}'}",
        "  glued: {service: web, cmd: 'echo ${NAME}_x'}",
      ].join("\n"),
    );
    // Then
    expect(section(result, "tooling")).toEqual({
      fmt: { service: "web", cmd: "docker inspect -f '{{{{.Id}}' $${NAME} $HOME $${1}", wrapper: true },
      dflt: { service: "web", cmd: "echo $${1:-core}", wrapper: true },
      glued: { service: "web", cmd: "echo $${NAME}_x", wrapper: true },
    });
    expect(summary(result)).toEqual([
      "generated tooling.fmt",
      "needs-review tooling.fmt.cmd",
      "generated tooling.dflt",
      "needs-review tooling.dflt.cmd",
      "generated tooling.glued",
    ]);
  });

  test("rejects names and orders Lando 4 cannot register", async () => {
    // Given / When
    const result = await translate(
      "tooling:\n  'x [a] <b>': {service: web, cmd: x}\n  'y z': {service: web, cmd: y}\n  imported: !load task.yml\n",
    );
    // Then
    expect(summary(result)).toEqual([
      "unsupported tooling.x [a] <b>",
      "unsupported tooling.y z",
      "unsupported tooling.imported",
    ]);
  });
});

describe("tags", () => {
  test("rewrites load and import tags to load expressions with the Lando 3 decoder", () => {
    // Given
    const cases = [
      ["!load", "scripts/build.sh", "{{ load('scripts/build.sh') | text }}"],
      ["!import", "scripts/word.sh", "{{ load('scripts/word.sh') | text }}"],
      ["!load", "data.json", "{{ load('data.json') | json }}"],
      ["!load", "data.yml", "{{ load('data.yml') | yaml }}"],
      ["!load", "settings.toml", "{{ load('settings.toml') | text }}"],
      ["!load", "notes.txt @json", "{{ load('notes.txt') | json }}"],
      ["!load", "script@string", "{{ load('script') | text }}"],
      ["!load", "values.yaml@yml", "{{ load('values.yaml') | yaml }}"],
    ] as const;
    for (const [tag, value, expected] of cases) {
      // When
      const lowered = lowerLegacyTag(makeLegacyTagged(tag, value, span));
      // Then
      expect(lowered).toMatchObject({ _tag: "expression", source: expected });
      expect(classifyAuthoringSource(expected)).toBe("expression");
    }
  });

  test("refuses tags that cannot become a text load", () => {
    // Given
    const cases = [
      makeLegacyTagged("!load", "logo.png@binary", span),
      makeLegacyTagged("!load", "/etc/passwd", span),
      makeLegacyTagged("!load", "it's.sh", span),
      makeLegacyTagged("!secret", "token", span),
      makeLegacyTagged("!load", { file: "x" }, span),
    ];
    // When / Then
    for (const tagged of cases) expect(lowerLegacyTag(tagged)._tag).toBe("unsupported");
  });
});

describe("events", () => {
  test("names the default service and preserves step order", async () => {
    // Given / When
    const result = await translate(
      [
        "services:",
        "  web: {type: compose, services: {image: 'nginx:1'}}",
        "  appserver: {type: 'php:8.3'}",
        "  node: {type: 'node:22'}",
        "tooling:",
        "  db-import: {service: node, cmd: import}",
        "events:",
        "  pre-start:",
        "    - mkdir -p /app/private",
        "    - node: !import scripts/paperback.sh",
        "    - appserver: [drush, cr]",
        "  post-db-import:",
        "    - drush updb",
        "  post-restart:",
        "    - appserver: drush cr",
        "  post-stop: []",
      ].join("\n"),
    );
    // Then
    expect(fragment(result).events).toEqual({
      "pre-start": [
        { cmd: "mkdir -p /app/private", service: "appserver", ephemeral: true },
        { cmd: "{{ load('scripts/paperback.sh') | text }}", service: "node", ephemeral: true },
        { cmd: "drush cr", service: "appserver", ephemeral: true },
      ],
      "post-db-import": [{ cmd: "drush updb" }],
      "post-restart": [{ cmd: "drush cr", service: "appserver" }],
    });
    expect(summary(result)).toEqual([
      "generated tooling.db-import",
      "generated events.pre-start.0",
      "needs-review events.pre-start.0",
      "needs-review events.pre-start.1",
      "rewritten events.pre-start.1.node",
      "needs-review events.pre-start.2",
      "rewritten events.post-db-import",
      "rewritten events.post-restart",
    ]);
  });

  test("flags container steps in events Lando 4 runs while their service may be down", async () => {
    // Given / When
    const result = await translate(
      [
        "services:",
        "  appserver: {type: 'php:8.3'}",
        "events:",
        "  pre-stop: [{appserver: backup}]",
        "  post-stop: [{appserver: cleanup}]",
        "  pre-destroy: [{appserver: backup}]",
        "  post-destroy: [{appserver: cleanup}]",
        "  post-start: [{appserver: warm}]",
      ].join("\n"),
    );
    // Then
    const notes = result.diagnostics.filter(
      ({ kind, keyPath }) => kind === "needs-review" && keyPath[0] === "events",
    );
    expect(notes.map(({ keyPath }) => keyPath.join("."))).toEqual([
      "events.pre-stop.0",
      "events.post-stop.0",
      "events.pre-destroy.0",
      "events.post-destroy.0",
    ]);
    expect(notes[1]?.remediation).toContain("pre-stop");
    expect(notes[3]?.remediation).toContain("pre-destroy");
    expect(notes[0]?.message).toContain("skips the step");
    expect(notes[1]?.message).toContain("one-off container");
    // Lando 3 started the service for these; Lando 4 runs post-stop's command in a one-off copy.
    expect(section(result, "events")).toEqual({
      "pre-stop": [{ cmd: "backup", service: "appserver" }],
      "post-stop": [{ cmd: "cleanup", service: "appserver", ephemeral: true }],
      "pre-destroy": [{ cmd: "backup", service: "appserver" }],
      "post-destroy": [{ cmd: "cleanup", service: "appserver" }],
      "post-start": [{ cmd: "warm", service: "appserver" }],
    });
  });

  test("runs pre-start container commands, bare or named, in a one-off container of the service", async () => {
    // Given / When
    const result = await translate(
      "services: {appserver: {type: 'php:8.3'}, node: {type: 'node:22'}}\nevents:\n  pre-start: [composer install, {node: npm ci}]\n",
    );
    // Then
    expect(section(result, "events")).toEqual({
      "pre-start": [
        { cmd: "composer install", service: "appserver", ephemeral: true },
        { cmd: "npm ci", service: "node", ephemeral: true },
      ],
    });
    const notes = result.diagnostics.filter(
      ({ kind, keyPath }) => kind === "needs-review" && keyPath[0] === "events",
    );
    expect(notes.map(({ remediation }) => remediation)).toEqual([
      "If the command needs a running appserver or another service, such as a database, move it to post-start.",
      "If the command needs a running node or another service, such as a database, move it to post-start.",
    ]);
  });

  test("keeps nested lando calls as shell steps so no converted event re-enters the runtime", async () => {
    // Given / When
    const result = await translate(
      "services: {appserver: {type: 'php:8.3'}}\ntooling:\n  a: {service: appserver, cmd: lando b}\n  b: {service: appserver, cmd: lando a}\nevents:\n  pre-a: [lando b]\n  post-b: [lando a]\n",
    );
    // Then
    const events = section(result, "events");
    expect(events).toEqual({
      "pre-a": [{ cmd: "lando b" }],
      "post-b": [{ cmd: "lando a" }],
    });
    const steps = isPlainRecord(events) ? Object.values(events).flat() : [];
    for (const step of steps) expect(Object.keys(isPlainRecord(step) ? step : {}).sort()).toEqual(["cmd"]);
  });

  test("drops events Lando 4 would reject", async () => {
    // Given / When
    const result = await translate(
      "services: {appserver: {type: 'php:8.3'}}\nevents:\n  pre-uninstall: [echo bye]\n  post-db-import: [drush cr]\n  post-pull: [echo]\n",
    );
    // Then
    expect(summary(result)).toEqual([
      "dropped events.pre-uninstall",
      "dropped events.post-db-import",
      "dropped events.post-pull",
    ]);
    expect(section(result, "events")).toBeUndefined();
  });

  test.each([
    ["an API-4 primary service", "services: {a: {type: compose}, b: {api: 4, primary: true, image: x}}", "b"],
    ["the first API-3 service", "services: {c: {type: compose}, d: {type: 'node:22'}}", "d"],
    ["the first Compose service", "services: {e: {type: compose, services: {image: x}}}", "e"],
    ["appserver", "{}", "appserver"],
  ])("falls back to %s", async (_label, services, expected) => {
    // Given / When
    const result = await translate(
      `${services.startsWith("{") ? "" : services}\nevents: {pre-start: [echo]}\n`,
    );
    // Then
    expect(section(result, "events")).toEqual({
      "pre-start": [{ cmd: "echo", service: expected, ephemeral: true }],
    });
  });

  test("preserves dynamic service selection for bracket events", async () => {
    // Given / When
    const result = await translate(
      "tooling:\n  who: {cmd: whoami, service: ':s', options: {s: {default: node}}}\nevents:\n  pre-who: [date]\n",
    );
    // Then
    expect(section(result, "events")).toEqual({ "pre-who": [{ cmd: "date" }] });
  });
});

test.each([
  ["a later file adds the task", "tooling:\n  report:\n    service: web\n    cmd: ls\n", "rewritten"],
  ["no file has the task", "tooling:\n  other:\n    service: web\n    cmd: ls\n", "dropped"],
])("reports one outcome for a task event when %s", async (_, local, kind) => {
  const result = await translateFiles([
    [
      ".lando.yml",
      "name: app\nservices:\n  web:\n    type: node:22\nevents:\n  post-report:\n    - web: echo done\n",
    ],
    [".lando.local.yml", local],
  ]);
  expect(summary(result).filter((line) => line.endsWith(" events.post-report"))).toEqual([
    `${kind} events.post-report`,
  ]);
  const converted = mergeLandofiles(result.outputs.map((output) => output.fragment).filter(isPlainRecord));
  expect(Object.keys(converted.events ?? {})).toEqual(kind === "dropped" ? [] : ["post-report"]);
});
