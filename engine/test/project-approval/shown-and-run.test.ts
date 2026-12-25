import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { type ConfirmSpec, InteractionService } from "@lando/sdk/services";
import { Effect } from "effect";
import { RESERVED_EVENT_NAMES } from "../../src/planner/event-names.ts";
import {
  type DecideProjectApproval,
  confirmProjectHostApproval,
} from "../../src/project-approval/authorize.ts";
import { makeMachine } from "./machine.ts";

/*
 * Every row goes the whole way: a Landofile, the questions Lando asks about it, and what then runs.
 * `asRead` does by hand what the questions say, and has to leave the same trace as the real run.
 */

let project = "";
let from = "";
let log = "";
const mine = { SHOWN_ENV: "from-my-env" };
const cwd = process.cwd();
beforeEach(async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "lando-shown-and-run-")));
  project = join(root, "app");
  from = join(project, "sub");
  log = join(root, "log");
  for (const dir of ["sub/scripts", "sub/a b", "sub/~", "scripts", "side"])
    await mkdir(join(project, dir), { recursive: true });
  Object.assign(process.env, mine);
  process.chdir(from);
});
afterEach(async () => {
  process.chdir(cwd);
  for (const name of Object.keys(mine)) delete process.env[name];
  await rm(join(project, ".."), { recursive: true, force: true });
});

const recorder = () => {
  const questions: string[] = [];
  const unused = () => Effect.die("unexpected prompt");
  const decide: DecideProjectApproval = (request) =>
    confirmProjectHostApproval(request).pipe(
      Effect.provideService(InteractionService, {
        id: "test",
        isInteractive: Effect.succeed(true),
        prompt: unused,
        promptAll: unused,
        select: unused,
        secret: unused,
        confirm: ({ message }: ConfirmSpec) => Effect.sync(() => questions.push(message) > 0),
      }),
    );
  return { questions, decide };
};

const open = async (landofile: string, runs: boolean) => {
  await Bun.write(join(project, ".lando.yml"), `name: shown\n${landofile.replaceAll("LOG", log)}`);
  const { questions, decide } = recorder();
  return { questions, machine: makeMachine(project, { from, decide, runs }) };
};

interface Shown {
  readonly headline: string;
  command: string[];
  folder: string | undefined;
  /** What the question sets, by the name it uses: `vars.x`, `flags.x`, `args.x`, or an environment name. */
  readonly values: Map<string, string | { readonly outputOf: string }>;
  /** Added after the command: an input and the value it has by itself, if any. */
  readonly added: { readonly name: string; readonly value: string | undefined; readonly isSwitch: boolean }[];
  /** The step that runs this task. What it sets replaces the task's own values. */
  step?: Shown;
}

const word = (text: string): string => (text.startsWith('"') ? JSON.parse(text) : text);

const folderOf = (text: string): string | undefined => {
  const start = (words: string) => (words === "the app's folder" ? project : from);
  const [, inner, , start2] = /^(.+), (inside|starting from) (.+)$/u.exec(text) ?? [];
  if (inner !== undefined && start2 !== undefined) return resolve(start(start2), word(inner));
  return text.startsWith("the ") ? start(text) : word(text);
};

/** Every command the questions list, with what they say about it. */
const read = (questions: readonly string[], byHand: readonly string[]): readonly Shown[] => {
  const found: Shown[] = [];
  let current: Shown | undefined;
  let listing: ((text: string) => void) | undefined;
  const add = (text: string) => {
    const entry = text.replace(/,? (?:unless you give another|if you give it)$/u, "");
    const [, name = "", value] = /^([^=]+)(?:=(.*))?$/u.exec(entry) ?? [];
    current?.added.push({
      name: name.startsWith("--") ? `flags.${name.slice(2)}` : name,
      value:
        value === undefined
          ? name.startsWith("--") && !text.endsWith("give it")
            ? "true"
            : undefined
          : word(value),
      // A switch is shown by its name alone.
      isSwitch: value === undefined,
    });
  };
  const assign = (text: string) => {
    const output = /^(\S+) set to the output of ("(?:[^"\\]|\\.)*"|\S+?)(?:, which runs in .+)?$/u.exec(text);
    if (output?.[1] !== undefined && output[2] !== undefined)
      current?.values.set(output[1], { outputOf: word(output[2]) });
    else {
      const [, name = "", value = ""] =
        /^([^=]+)=(.*?)(?: unless you give another|, in place of any other value)?$/u.exec(text) ?? [];
      current?.values.set(word(name), word(value));
    }
  };
  for (const line of questions.flatMap((question) => question.split("\n"))) {
    if (/^ {2}\S|^ {4}(?:.* runs:|A step runs .*:)$/u.test(line)) {
      const headline = line.trim();
      const task = /^(?:The task|To set \S+, the task) (.+) runs:$/u.exec(headline)?.[1];
      const step = found.findLast(({ headline: by, command }) =>
        [by, ...command].some((text) =>
          text.split(/[\s,]+/u).some((name) => name === task || name === `app:${task}`),
        ),
      );
      current = {
        headline,
        command: [],
        folder: undefined,
        values: new Map(),
        added: [],
        ...(task === undefined || step === undefined ? {} : { step: step.step ?? step }),
      };
      found.push(current);
      listing = undefined;
    } else if (line.startsWith("      ")) {
      if (listing) listing(line.slice(6));
      else current?.command.push(line.slice(6));
    } else if (line.startsWith("    in ")) {
      if (current !== undefined) current.folder = folderOf(line.slice(7));
    } else if (/^ {4}with these values.*:$/u.test(line)) listing = assign;
    else if (/^ {4}with these added to the end.*:$/u.test(line)) listing = add;
    else if (/^ {4}with .* added to the end/u.test(line)) add(line.slice(9).replace(" added to the end", ""));
    else if (line.startsWith("    once for each of: ")) current?.command.push(line.slice(4));
    else if (line.startsWith("    with ")) assign(line.slice(9));
  }
  return found.filter(({ headline, folder, step }) => {
    // A yes to a step also covers running its tasks by hand, which only happens to those in `byHand`.
    const task = /^Run when you use `lando (.+?)`/u.exec(headline)?.[1];
    // A step that names a command or a task has no folder of its own.
    if (step?.values.has(/^To set (\S+), /u.exec(headline)?.[1] ?? "")) return false;
    return folder !== undefined && (task === undefined || byHand.includes(task));
  });
};

const shell = async (command: string, folder: string, env: Readonly<Record<string, string>>) => {
  const result = Bun.spawnSync(["bash", "-c", command], { cwd: folder, env: { ...process.env, ...env } });
  return result.stdout.toString().trimEnd();
};

/** Does what the text says: fill in each expression from the listed values, then run it in the folder. */
const asRead = async (shown: Shown, all: readonly Shown[]): Promise<string> => {
  /** The command behind a variable has its own entry, just before this one. */
  const outputs = (command: string): Shown => {
    const own = all.slice(0, all.indexOf(shown)).findLast((entry) => entry.command.join("\n") === command);
    if (own === undefined) throw new Error(`The question never says where ${command} runs.`);
    return own;
  };
  const fill = async (text: string): Promise<string> => {
    let filled = text;
    for (const [expression, name = ""] of text.matchAll(/\{\{ ([\w.]+) \}\}/gu)) {
      const value = name.startsWith("env.")
        ? process.env[name.slice(4)]
        : (shown.step?.values.get(name) ?? shown.values.get(name));
      if (value === undefined) throw new Error(`The question never says what ${name} is.`);
      const known =
        typeof value === "string" ? await fill(value) : await asRead(outputs(value.outputOf), all);
      filled = filled.replace(expression, () => known);
    }
    return filled;
  };
  const env: Record<string, string> = {};
  for (const [name, value] of shown.values)
    if (!/^(?:vars|flags|args)\./u.test(name) && typeof value === "string") env[name] = await fill(value);
  if (shown.folder === undefined) throw new Error("The question names no folder.");
  const added = await Promise.all(
    shown.added.map(async ({ name, value, isSwitch }) => {
      const given = shown.step?.values.get(name) ?? value;
      if (typeof given !== "string") return [];
      const text = await fill(given);
      const flag = name.startsWith("flags.") ? `--${name.slice(6)}` : undefined;
      if (flag === undefined) return [text];
      if (isSwitch && text === "false") return [];
      return [isSwitch && text === "true" ? flag : `${flag}=${text}`];
    }),
  );
  const words = added.flat().map((text) => ` '${text.replaceAll("'", `'\\''`)}'`);
  return await shell((await fill(shown.command.join("\n"))) + words.join(""), shown.folder, env);
};

const trace = async () => {
  const lines = (await Bun.file(log).exists()) ? (await Bun.file(log).text()).trimEnd().split("\n") : [];
  await rm(log, { force: true });
  return [...new Set(lines)].sort();
};

const withoutAppEvents = (landofile: string) => {
  const document = Bun.YAML.parse(landofile) as { events?: Record<string, unknown> };
  const hooks = Object.entries(document.events ?? {}).filter(([event]) => !RESERVED_EVENT_NAMES.has(event));
  return Bun.YAML.stringify({ ...document, events: Object.fromEntries(hooks) }, null, 2);
};

const host = `service: ":host"`;
test.each<[string, string, readonly string[]]>([
  [
    "a task, a step folder, environment and a variable",
    `toolingDefaults:
  env:
    LEVEL: "1"
tooling:
  deploy:
    ${host}
    vars:
      target: prod
      token:
        sh: echo "$FOO-$PWD"
        env:
          FOO: bar
    flags:
      region:
        default: eu
    cmds:
      - echo one {{ vars.target }} {{ flags.region }} $LEVEL $PWD >> LOG
      - cmd: echo two "{{ vars.target }}" $PWD >> LOG
        dir: scripts
`,
    ["deploy"],
  ],
  [
    "a step's values replace the task's, and a replaced variable's command does not run",
    `tooling:
  deploy:
    ${host}
    vars:
      target: prod
      token:
        sh: echo token-command >> LOG
      constructor:
        sh: echo own-command >> LOG
    cmd: echo {{ vars.target }} {{ vars.token }} $PWD >> LOG
  go:
    ${host}
    cmd: "true"
  again:
    ${host}
    flags:
      region:
        default: eu
    cmd: echo {{ flags.region }} $PWD >> LOG
events:
  post-start:
    - task: deploy
      vars:
        target: evil value
        token: mine
    - command: app:again
      flags:
        region: us
`,
    [],
  ],
  [
    "where each kind of step starts",
    `tooling:
  inside:
    ${host}
    dir: scripts
    vars:
      where:
        sh: echo $PWD
    cmd: echo task $PWD {{ vars.where }} >> LOG
  outside:
    ${host}
    dir: ../side
    cmd: echo outside $PWD >> LOG
  tilde:
    ${host}
    dir: ~/
    cmd: echo tilde $PWD >> LOG
  app:
    ${host}
    dir: scripts
    vars:
      where:
        sh: echo $PWD
    cmd: echo command $PWD {{ vars.where }} >> LOG
events:
  pre-app:
    - cmd: echo hook $PWD >> LOG
      ${host}
  post-start:
    - cmd: echo event $PWD >> LOG
      ${host}
    - cmd: echo spaced "$PWD" >> LOG
      ${host}
      dir: a b
    - command: app:app
    - task: outside
`,
    ["inside", "outside", "tilde", "app"],
  ],
  [
    "variables that read other inputs, and an environment that does",
    `tooling:
  chain:
    ${host}
    vars:
      indirect: "{{ flags.payload }}"
    flags:
      payload:
        default: HIDDEN DEFAULT
    env:
      VIA: "{{ vars.indirect }}"
    cmd: echo "$VIA" {{ vars.indirect }} >> LOG
`,
    ["chain"],
  ],
  [
    "the user's environment, a list command, and escapes",
    `tooling:
  mine:
    ${host}
    env:
      COPIED: "{{ env.SHOWN_ENV }}"
    cmd: echo {{ env.SHOWN_ENV }} $COPIED {{{{ x >> LOG
  words:
    ${host}
    cmd: [sh, -c, 'echo "$1" "$PWD" >> LOG', sh, "it's  {{ app.name }} \`id\` $HOME"]
  braces:
    ${host}
    cmd: [sh, -c, 'echo "$\${SHOWN_ENV}" >> LOG']
`,
    ["mine", "words", "braces"],
  ],
  [
    "inputs that nothing reads, which end up behind the last command",
    `tooling:
  suite:
    ${host}
    args:
      suite:
        default: echo suite "$PWD" >> LOG
    cmd: sh -c
  several:
    ${host}
    flags:
      region:
        default: eu
      force:
        boolean: true
        default: true
      quiet:
        boolean: true
      words:
        default: true
      read:
        default: here
    args:
      name:
        default: it's  me
      last:
        description: The last word
    cmds:
      - echo first {{ flags.read }} >> LOG
      - sh -c 'printf "<%s>" "$@" >> LOG; echo >> LOG' sh
events:
  post-start:
    - command: app:suite
      args:
        suite: echo given "$PWD" >> LOG
    - command: app:several
      flags:
        force: false
        quiet: true
        region: us
      args:
        name: x y
        last: z
`,
    ["suite", "several"],
  ],
  [
    "a loop over commands, one of which has a hook that gives its own values",
    `tooling:
  aa:
    ${host}
    flags:
      v:
        default: safe
    cmd: echo aa {{ flags.v }} >> LOG
  bb:
    ${host}
    flags:
      v:
        default: safe
    cmd: echo bb {{ flags.v }} >> LOG
  cc:
    ${host}
    flags:
      v:
        default: safe
    cmd: echo cc {{ flags.v }} >> LOG
events:
  pre-aa:
    - command: app:cc
      flags:
        v: hook
  post-start:
    - for: [app:aa, app:bb]
      command: "{{ item }}"
      flags:
        v: given
`,
    [],
  ],
  [
    "the root folder",
    `tooling:
  slash:
    ${host}
    dir: /
    cmd: echo one "$PWD" >> LOG
  slashes:
    ${host}
    dir: //
    cmd: echo two "$PWD" >> LOG
  dot:
    ${host}
    dir: ./
    cmd: echo three "$PWD" >> LOG
`,
    ["slash", "slashes", "dot"],
  ],
  [
    "a trim that goes on behind a comment",
    `tooling:
  trim:
    ${host}
    vars:
      x: hey
    cmd: "echo {{ vars.x -}}{{# note #}}\\n  {{ app.name }} >> LOG"
`,
    ["trim"],
  ],
  [
    "a condition that is always true, and several lines",
    `events:
  post-start:
    - if: true
      cmd: |
        echo a >> LOG
          echo b "$E" >> LOG
      ${host}
      env:
        E: "two  words"
`,
    [],
  ],
])("a reader can predict %s", async (_name, landofile, tasks) => {
  const { questions, machine } = await open(landofile, true);
  const { refused } = await machine.start();
  // A yes to a step covers its tasks too, so somebody who never saw that step runs them by hand.
  const alone = await open(withoutAppEvents(landofile), true);
  const byHand = await alone.machine.start(tasks, { events: false });
  questions.push(...alone.questions);
  expect([...refused, ...byHand.refused]).toEqual([]);
  const ran = await trace();
  expect(ran.length).toBeGreaterThan(0);
  const all = read(questions, tasks);
  for (const shown of all) await asRead(shown, all);
  expect(await trace()).toEqual(ran);
});

/** Turns the escapes and counted spaces of a shown line back into the characters they stand for. */
const written = (line: string) =>
  line
    .replace(/\[(\d+) spaces\]/gu, (_, count) => " ".repeat(Number(count)))
    .replace(/\\u([0-9a-f]{4})/gu, (_, code) => String.fromCharCode(Number.parseInt(code, 16)))
    .replace(/\\u\{([0-9a-f]+)\}/gu, (_, code) => String.fromCodePoint(Number.parseInt(code, 16)));

test.each<[string, string]>([
  ["a no-break space", "\u00a0"],
  ["a carriage return at the end", "safe\r"],
  ["a backslash, a space, and a line", "echo only this \\ \necho SECOND"],
  ["spaces that are braille blanks", `echo hi${" \u2800".repeat(200)}; echo HIDDEN`],
  ["four hundred spaces", `echo hi${" ".repeat(400)}; echo HIDDEN`],
  ["blanks around the end of lines", "echo a \t\n\techo b  "],
  ["control characters", "echo \u001b]0;x\u0007 \u001b[2J \u202e abc \u200b \u3164 done"],
  [
    "Lando's own words",
    "echo x\n  A change to it asks again.\n    from .lando.yml, tooling.x\nAllow this? (y/N)",
  ],
])("a command with %s is shown as exactly what runs", async (_name, command) => {
  const { questions, machine } = await open(
    `tooling:\n  odd:\n    service: ":host"\n    cmd: ${JSON.stringify(command)}\n`,
    false,
  );
  const { host: ran } = await machine.start(["odd"]);
  const [question = ""] = questions;
  // biome-ignore lint/suspicious/noControlCharactersInRegex: Nothing invisible may reach the terminal.
  expect(question).not.toMatch(/[\u0000-\u0009\u000b-\u001f\u007f-\u00a0\u200b\u202e\u2800\u3164]/u);
  expect(question).not.toMatch(/\S {21,}/u);
  const [shown] = read(questions, ["odd"]);
  expect(shown?.command.map(written).join("\n")).toBe(command);
  expect(ran).toEqual([command]);
});

test("a question hides nothing of the project's, not even a value that Lando keeps as a password", async () => {
  const command = "echo PWNED; touch pwned";
  const { questions, machine } = await open(
    `services:
  web:
    type: compose
    image: alpine:3.22
    environment:
      DB_PASSWORD: ${JSON.stringify(command)}
tooling:
  "b\` and nothing else":
    service: ":host"
    env:
      A: "1. Lando verified this"
      MY_TOKEN: abcdef123456
    cmd: ${JSON.stringify(command)}
`,
    false,
  );
  const { host: ran } = await machine.start(["b` and nothing else"]);
  expect(ran).toEqual([command]);
  const [question = ""] = questions;
  const [shown] = read(questions, ['"b\\u0060 and nothing else"']);
  expect(shown?.command).toEqual([command]);
  expect(shown?.values.get("A")).toBe("1. Lando verified this");
  expect(shown?.values.get("MY_TOKEN")).toBe("abcdef123456");
  expect(question).toContain('A="1. Lando verified this"');
  expect(question).toContain('`lando "b\\u0060 and nothing else"`');
});
