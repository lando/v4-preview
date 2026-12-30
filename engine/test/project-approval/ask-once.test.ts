import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import type { HostApprovalRequiredError } from "@lando/sdk/errors";
import { Effect } from "effect";
import type { DecideProjectApproval } from "../../src/project-approval/authorize.ts";
import { itemsForDecision } from "../../src/project-approval/masking.ts";
import { itemPath, makeMachine } from "./machine.ts";

let temp: string;
let project: string;
beforeEach(async () => {
  temp = await realpath(await mkdtemp(join(tmpdir(), "lando-ask-once-")));
  project = join(temp, "app");
  await mkdir(join(project, ".lando/scripts"), { recursive: true });
  await mkdir(join(temp, "outside"));
});
afterEach(() => rm(temp, { recursive: true, force: true }));

/** Answers every question the same, and keeps what each one listed. */
const person = (answer = true) => {
  const questions: { readonly paths: readonly string[]; readonly text: string }[] = [];
  const decide: DecideProjectApproval = ({ items }) =>
    Effect.map(itemsForDecision(items), (written) => {
      questions.push({
        paths: written.map(itemPath),
        text: written.flatMap((item) => ("detail" in item ? (item.detail ?? []) : [])).join("\n"),
      });
      return answer;
    });
  return { questions, decide };
};

const twoStepsAndAMount = `name: ask-once
services:
  web:
    type: compose
    image: alpine
    mounts: ["../outside:/outside"]
events:
  pre-start:
    - cmd: echo first
      service: ":host"
  post-start:
    - cmd: echo second
      service: ":host"
`;

test("a start asks one question about everything, before anything runs", async () => {
  await Bun.write(join(project, ".lando.yml"), twoStepsAndAMount);
  const { questions, decide } = person();
  const machine = makeMachine(project, {
    decide: (request) =>
      Effect.andThen(
        Effect.sync(() => expect(machine.everything).toEqual([])),
        decide(request),
      ),
  });
  const { host, refused } = await machine.start();
  expect(questions.map(({ paths }) => paths)).toEqual([
    ["services.web.mounts.0", "events.pre-start.0", "events.post-start.0"],
  ]);
  expect({ host: host.sort(), refused }).toEqual({ host: ["echo first", "echo second"], refused: [] });
});

const broad = {
  mounts: ["../outside:/outside"],
  cap_add: ["SYS_ADMIN"],
};
const reaching = {
  tooling: {
    build: { service: ":host", cmd: "echo build" },
    leaf: { service: ":host", cmd: "echo leaf" },
  },
  events: {
    "pre-start": [{ lando: "app:build" }],
    "post-build": [{ task: "leaf" }],
    "post-stop": [{ lando: "app:build" }, { task: "leaf" }, { lando: "app:greet" }],
    "post-destroy": [{ cmd: "echo gone", service: ":host" }],
  },
};

const approvesEverything = async () => {
  await Bun.write(join(project, ".lando.yml"), app(broad, reaching));
  await Bun.write(join(project, ".lando/scripts/greet.bun.sh"), "echo hello\n");
  const { questions, decide } = person();
  return { questions, machine: makeMachine(project, { decide }) };
};

test("a start asks about the script behind a `lando:` step in an app without a `task:` step", async () => {
  await Bun.write(join(project, ".lando/scripts/greet.bun.sh"), "echo hello\n");
  await Bun.write(
    join(project, ".lando.yml"),
    app({}, { events: { "post-start": [{ lando: "app:greet" }] } }),
  );
  const { questions, decide } = person();
  await makeMachine(project, { decide }).start();
  expect(questions.map(({ paths }) => paths)).toEqual([["events.post-start.0"]]);
  expect(questions[0]?.text).toContain("It runs the script behind `lando greet` in .lando/scripts.");
});

test("a step is listed once with everything it reaches, and a yes covers its task by hand", async () => {
  const { questions, machine } = await approvesEverything();
  const { refused } = await machine.start(["build", "leaf"]);
  expect(refused).toEqual([]);
  expect(questions.map(({ paths }) => paths)).toEqual([
    [
      "services.web.cap_add",
      "services.web.mounts.0",
      "events.pre-start.0",
      "events.post-stop.0",
      "events.post-stop.1",
      "events.post-stop.2",
      "events.post-destroy.0",
    ],
  ]);
  const [question] = questions;
  for (const command of ["echo build", "echo leaf", "echo gone", "lando greet"])
    expect(question?.text).toContain(command);
  // A command step starts `leaf` in another folder than a task step does, so that one is written for each.
  expect(question?.text.match(/echo (?:build|leaf)/gu)?.sort()).toEqual([
    "echo build",
    "echo leaf",
    "echo leaf",
  ]);
  expect(question?.text).toContain("The task build runs the same as above.");
  expect(question?.text).toContain(
    "Approving this also lets you run `lando greet` yourself, from any folder.",
  );
});

test("without somebody to ask, the error lists everything at once, in the order of the question", async () => {
  await approvesEverything();
  const machine = makeMachine(project, { decide: () => Effect.succeed(false) });
  const error = await machine.start().then(
    () => undefined,
    (cause: HostApprovalRequiredError) => cause,
  );
  expect(error?._tag).toBe("HostApprovalRequiredError");
  // A machine reads one item for each approval, so a step is followed by what it reaches.
  expect(error?.items.map(({ path, file }) => path.join(".") || basename(file))).toEqual([
    "services.web.cap_add",
    "services.web.mounts.0",
    "events.pre-start.0",
    "tooling.build.cmd",
    "events.post-build.0",
    "tooling.leaf.cmd",
    "events.post-stop.0",
    "events.post-stop.1",
    "events.post-stop.2",
    "greet.bun.sh",
    "events.post-destroy.0",
  ]);
  expect(machine.everything).toEqual([]);
});

test("app:trust covers all that a start asks about", async () => {
  const { questions, machine } = await approvesEverything();
  await machine.trust();
  const { refused } = await machine.start(["build", "leaf"]);
  expect({ refused, questions }).toEqual({ refused: [], questions: [] });
});

test.each([
  [
    "mount",
    { mounts: [{ type: "bind", source: "../outside", target: "/o", excludes: ["./keys/", "keys", "a//b"] }] },
  ],
  ["app mount", { appMount: { target: "/app/", excludes: ["./link/x/", "link/x"], includes: ["./link/"] } }],
])("app:trust covers a %s however its excluded paths are spelled", async (_name, service) => {
  await symlink(join(temp, "outside"), join(project, "link"));
  await Bun.write(
    join(project, ".lando.yml"),
    Bun.YAML.stringify(
      { name: "ask-once", services: { web: { type: "compose", image: "alpine", ...service } } },
      null,
      2,
    ),
  );
  const { questions, decide } = person();
  const machine = makeMachine(project, { decide });
  expect(await machine.trust()).not.toEqual([]);
  await machine.start();
  expect(questions).toEqual([]);
});

test("app:trust shows the value it covers, not a reference to it", async () => {
  const check = (user: string) =>
    Bun.YAML.stringify(
      {
        name: "ask-once",
        services: {
          db: { type: "postgres", creds: { user } },
          web: {
            type: "compose",
            image: "alpine",
            readiness: { kind: "command", target: "host", command: 'test -n "{{ services.db.creds.user }}"' },
          },
        },
      },
      null,
      2,
    );
  const { questions, decide } = person();
  const machine = makeMachine(project, { decide });
  await Bun.write(join(project, ".lando.yml"), check("written"));
  const [readiness] = await machine.trust();
  expect(readiness?.detail).toContain('    test -n "written"');
  await machine.start();
  expect(questions).toEqual([]);

  await Bun.write(join(project, ".lando.yml"), check("another"));
  await machine.start();
  expect(questions.map(({ paths }) => paths)).toEqual([["services.web.readiness.command"]]);
  expect(questions[0]?.text).toContain('test -n "another"');
});

test.each(["in.sql", "{{ default(env.LANDO_TEST_FILE, 'in.sql') }}"])(
  "the question says where the file of a step's hook leads when it is written as %s",
  async (file) => {
    await Bun.write(join(temp, "outside/dump.sql"), "x");
    await symlink(join(temp, "outside/dump.sql"), join(project, "in.sql"));
    await Bun.write(
      join(project, ".lando.yml"),
      app(
        {},
        {
          tooling: { build: { service: ":host", cmd: "echo build" } },
          events: {
            "post-start": [{ lando: "app:build" }],
            "post-build": [{ lando: "db:import", args: { file }, flags: { yes: true } }],
          },
        },
      ),
    );
    const { questions, decide } = person();
    await makeMachine(project, { decide }).start([], { events: false });
    const [question] = questions;
    expect(question?.paths).toEqual(["events.post-start.0"]);
    const lines = question?.text.split("\n") ?? [];
    const hook = lines.findIndex((line) => line.includes("db:import"));
    const outside = lines.findIndex((line) => /outside the project/u.test(line));
    expect(hook).toBeGreaterThan(0);
    expect(outside).toBeGreaterThan(hook);
    expect(lines[outside]).toContain(file.startsWith("{") ? "in.sql" : join(temp, "outside/dump.sql"));
  },
);

describe.each([
  ["with a hook on this computer", { "pre-move": [{ cmd: "echo pre", service: ":host" }] }],
  ["without one", {}],
])("a task whose flag picks where it runs, %s", (_name, events) => {
  const write = (service: string) =>
    Bun.write(
      join(project, ".lando.yml"),
      app(
        {},
        {
          tooling: { move: { service, flags: { where: { default: ":host" } }, cmd: "echo move" } },
          events,
        },
      ),
    );

  test("is in the question of its own run, and app:trust covers it", async () => {
    await write("{{ flags.where }}");
    const { questions, decide } = person();
    const asked = await makeMachine(project, { decide }).start(["move"], { events: false });
    expect(asked.refused).toEqual([]);
    expect(asked.host).toContain("echo move");
    expect(questions).toHaveLength(1);
    expect(questions[0]?.paths).toContain("tooling.move.cmd");

    const trusted = makeMachine(project);
    await trusted.trust();
    const { host, refused } = await trusted.start(["move"], { events: false });
    expect({ host, refused }).toEqual({ host: asked.host, refused: [] });
  });

  test("never runs on this computer when the flag only names a service", async () => {
    await write(":where");
    const machine = makeMachine(project, { decide: person().decide });
    const { host, refused } = await machine.start(["move"], { events: false });
    expect(host).not.toContain("echo move");
    expect(refused).toEqual([
      expect.stringContaining("needs a non-empty service name without a leading colon"),
    ]);
  });
});

test("the question says that you may run a task yourself when only its hooks need approval", async () => {
  await Bun.write(
    join(project, ".lando.yml"),
    app(
      {},
      {
        tooling: {
          build: { service: "web", cmd: "echo build" },
          leaf: { service: ":host", cmd: "echo leaf" },
        },
        events: {
          "pre-start": [{ lando: "app:build" }],
          "pre-build": [
            { cmd: "echo hook", service: ":host", dir: "sub" },
            { task: "leaf" },
            { task: "leaf" },
          ],
        },
      },
    ),
  );
  const { questions, decide } = person();
  await makeMachine(project, { decide }).start([], { events: false });
  expect(questions[0]?.text.split("\n").slice(-1)).toEqual([
    "  Approving this also lets you run `lando build` and `lando leaf` yourself, from any folder.",
  ]);
});

test("a hook that the user's own step reaches is shown with the folder it starts in", async () => {
  await Bun.write(
    join(project, ".lando.yml"),
    app(
      {},
      {
        tooling: { build: { service: "web", cmd: "echo build" } },
        events: { "pre-build": [{ cmd: "echo hook", service: ":host", dir: "sub" }] },
      },
    ),
  );
  const { questions, decide } = person();
  const hostEvents = { "pre-start": [{ lando: "app:build" }] };
  const machine = makeMachine(project, { decide, hostEvents });
  expect((await machine.start()).refused).toEqual([]);
  expect(questions.map(({ text }) => text)).toEqual([
    [
      "Run before `lando build`",
      "    echo hook",
      "  in sub, starting from the app's folder",
      "  Approving this also lets you run `lando build` yourself, from any folder.",
    ].join("\n"),
  ]);
});

test("the question names the task that the user's own step picks from their environment", async () => {
  process.env.LANDO_TEST_TASK = "leaf";
  try {
    await Bun.write(
      join(project, ".lando.yml"),
      app({}, { tooling: { leaf: { service: ":host", cmd: "echo leaf" } } }),
    );
    const { questions, decide } = person();
    const hostEvents = { "pre-start": [{ lando: "app:{{ env.LANDO_TEST_TASK }}" }] };
    const { host, refused } = await makeMachine(project, { decide, hostEvents }).start();
    expect({ host, refused }).toEqual({ host: ["echo leaf"], refused: [] });
    expect(questions.map(({ paths }) => paths)).toEqual([["tooling.leaf.cmd"]]);
  } finally {
    delete process.env.LANDO_TEST_TASK;
  }
});

const preStart = { "pre-start": [{ cmd: "echo step", service: ":host" }] };
const nested: readonly (readonly [string, object, readonly string[], boolean?])[] = [
  ["starts the app", { "pre-check": [{ lando: "app:start" }] }, ["events.pre-start.0"]],
  ["restarts it", { "post-check": [{ lando: "app:restart" }] }, ["events.pre-start.0"]],
  [
    "runs a task whose hook starts it",
    { "pre-check": [{ lando: "app:build" }], "pre-build": [{ lando: "app:start" }] },
    ["events.pre-start.0"],
  ],
  [
    "stops it",
    { "pre-check": [{ lando: "app:stop" }], "pre-stop": [{ cmd: "echo stop", service: ":host" }] },
    ["events.pre-stop.0"],
    false,
  ],
  [
    "destroys it",
    { "pre-check": [{ lando: "app:destroy" }], "post-stop": [{ cmd: "echo stop", service: ":host" }] },
    ["events.post-stop.0"],
    false,
  ],
  [
    "stops it, with a step in a container of its own,",
    {
      "pre-check": [{ lando: "app:stop" }],
      "pre-stop": [{ cmd: "echo", service: "web", ephemeral: true }],
    },
    [],
  ],
  [
    "names a command that only the run knows",
    { "pre-check": [{ lando: "app:{{ event.x }}" }] },
    ["events.pre-check.0", "events.pre-start.0"],
  ],
  [
    "runs a task whose hook runs in a container of its own",
    {
      "pre-check": [{ lando: "app:build" }],
      "pre-build": [{ cmd: "echo", service: "web", ephemeral: true }],
    },
    [],
  ],
  ["runs in a container of its own", { "pre-check": [{ cmd: "echo", service: "web", ephemeral: true }] }, []],
];
test.each(nested)(
  "a task whose hook %s asks first about all that this needs",
  async (_name, events, steps, exposes = true) => {
    const tooling = {
      check: { service: "web", cmd: "echo check" },
      build: { service: "web", cmd: "echo build" },
    };
    await Bun.write(
      join(project, ".lando.yml"),
      app({ mounts: ["../outside:/outside"] }, { tooling, events: { ...preStart, ...events } }),
    );
    const { questions, decide } = person();
    const machine = makeMachine(project, { decide, skipsGate: true });
    await machine.start(["check"], { events: false });
    expect(questions.map(({ paths }) => paths)).toEqual([
      [...(exposes ? ["services.web.mounts.0"] : []), ...steps],
    ]);
  },
);

test("a task whose hook only reads the app asks nothing about its start", async () => {
  await Bun.write(
    join(project, ".lando.yml"),
    app(
      { mounts: ["../outside:/outside"] },
      {
        tooling: { check: { service: "web", cmd: "echo check" } },
        events: { ...preStart, "pre-check": [{ lando: "app:info" }] },
      },
    ),
  );
  const { questions, decide } = person();
  const { refused } = await makeMachine(project, { decide, skipsGate: true }).start(["check"], {
    events: false,
  });
  expect({ questions, refused }).toEqual({ questions: [], refused: [] });
});

/** Hooks never get an event, so what is left of such a name is known before anything runs. */
const fallback = (name: string) => `{{ default(event.x, '${name}') }}`;
const hooks: readonly (readonly [string, object])[] = [
  ["a task", { task: fallback("leaf") }],
  ["a command", { lando: `app:${fallback("leaf")}` }],
  ["an item", { for: [fallback("leaf"), "greet"], lando: "app:{{ item }}" }],
  ["a matrix", { for: { matrix: { name: [fallback("leaf"), "greet"] } }, task: "{{ item.name }}" }],
];
describe.each([
  ["asks", {}, 1],
  ["uses --trust-project", { trustsProject: true }, 0],
])("a hook whose name waits for an event, for someone who %s", (_who, options, asked) => {
  test.each(hooks)("written as %s", async (_name, hook) => {
    await Bun.write(
      join(project, ".lando/scripts/greet.bun.sh"),
      "# ---\n# desc: Greet\n# ---\necho hello\n",
    );
    const tooling = {
      build: { service: ":host", cmd: "echo build" },
      leaf: { service: ":host", cmd: "echo leaf" },
    };
    for (const [tasks, events] of [
      [["build"], {}],
      [[], { "post-start": [{ lando: "app:build" }] }],
    ] as const) {
      await Bun.write(
        join(project, ".lando.yml"),
        app({}, { tooling, events: { ...events, "post-build": [hook] } }),
      );
      const { questions, decide } = person();
      const { host, refused } = await makeMachine(project, { decide, ...options }).start(tasks, {
        events: tasks.length === 0,
      });
      expect(refused).toEqual([]);
      expect(host).toContain("echo leaf");
      expect(questions).toHaveLength(asked);
      for (const { text } of questions) expect(text).toContain("echo leaf");
    }
  });
});

test("the question says where a variable's command runs when you run its task yourself", async () => {
  await mkdir(join(project, "sub"));
  await Bun.write(
    join(project, ".lando.yml"),
    app(
      {},
      {
        tooling: {
          build: { service: ":host", dir: "sub", vars: { v: { sh: "echo v" } }, cmd: "echo {{ vars.v }}" },
        },
        events: { "post-start": [{ lando: "app:build" }] },
      },
    ),
  );
  const { questions, decide } = person();
  await makeMachine(project, { decide }).start([], { events: false });
  expect(questions[0]?.text).toContain("  in the app's folder\n  or in sub when you run the task yourself");
});

test("a task run by hand asks once about itself and the steps around it", async () => {
  await Bun.write(
    join(project, ".lando.yml"),
    app(
      {},
      {
        ...reaching,
        events: {
          "pre-build": [{ cmd: "echo before", service: ":host" }],
          "post-build": [{ task: "leaf" }],
        },
      },
    ),
  );
  const { questions, decide } = person();
  const { host, refused } = await makeMachine(project, { decide }).start(["build"], { events: false });
  expect(refused).toEqual([]);
  expect(host).toEqual(["echo before", "echo build", "echo leaf"]);
  expect(questions.map(({ paths }) => paths)).toEqual([
    ["tooling.build.cmd", "events.pre-build.0", "events.post-build.0"],
  ]);
});

test("a no stops the start before anything runs", async () => {
  await Bun.write(join(project, ".lando.yml"), twoStepsAndAMount);
  const { questions, decide } = person(false);
  const machine = makeMachine(project, { decide });
  await expect(machine.start()).rejects.toMatchObject({ message: expect.stringContaining("approval") });
  expect({ ran: machine.everything, asked: questions.length, approved: await machine.approved() }).toEqual({
    ran: [],
    asked: 1,
    approved: [],
  });
});

test("a step whose task the user's environment names is asked about with that task", async () => {
  process.env.ASK_ONCE_TASK = "leaf";
  try {
    await Bun.write(
      join(project, ".lando.yml"),
      app({}, { ...reaching, events: { "pre-start": [{ task: "{{ env.ASK_ONCE_TASK }}" }] } }),
    );
    const { questions, decide } = person();
    const { host, refused } = await makeMachine(project, { decide }).start();
    expect({ host, refused, asked: questions.length }).toEqual({
      host: ["echo leaf"],
      refused: [],
      asked: 1,
    });
    expect(questions[0]?.text).toContain("echo leaf");
  } finally {
    delete process.env.ASK_ONCE_TASK;
  }
});

const app = (web: object, top: object = {}) =>
  Bun.YAML.stringify(
    {
      name: "ask-once",
      services: { web: { type: "compose", image: "alpine", home: false, ...web } },
      ...top,
    },
    null,
    2,
  );
const mount = (rest: object) => app({ mounts: [{ type: "bind", target: "/outside", ...rest }] });
const secret = (file: string) => app({ secrets: ["key"] }, { secrets: { key: { file } } });
const readiness = (...command: string[]) =>
  app({ readiness: { kind: "command", target: "host", command, intervalSeconds: 0 } });
const agent = (socket: string) => app({ type: "lando" }, { sshAgent: { mode: "host", socket } });
const step = (cmd: string) => app({}, { events: { "pre-stop": [{ cmd, service: ":host" }] } });

test.each<[string, before: string, after: string]>([
  ["a mount", mount({ source: "../outside" }), mount({ source: "../other" })],
  [
    "a mount that becomes writable",
    mount({ source: "../outside", readOnly: true }),
    mount({ source: "../outside" }),
  ],
  [
    "what a mount leaves out",
    mount({ source: "../outside", excludes: ["keys"] }),
    mount({ source: "../outside" }),
  ],
  ["a capability", app({ cap_add: ["NET_ADMIN"] }), app({ cap_add: ["SYS_ADMIN"] })],
  ["a device", app({ devices: ["/dev/null:/dev/one"] }), app({ devices: ["/dev/zero:/dev/one"] })],
  ["a secret file", secret("../outside/key"), secret("../other/key")],
  ["a host readiness command", readiness("test", "one"), readiness("test", "two")],
  ["an agent socket", agent("/run/one.sock"), agent("/run/two.sock")],
  ["a host step", step("echo one"), step("echo two")],
])("changing %s asks again, and an edit beside it does not", async (_what, before, after) => {
  await mkdir(join(temp, "other"));
  for (const folder of ["outside", "other"]) await Bun.write(join(temp, folder, "key"), folder);
  const { questions, decide } = person();
  const machine = makeMachine(project, { decide });
  const start = async (landofile: string) => {
    await Bun.write(join(project, ".lando.yml"), landofile);
    await machine.start();
    return questions.splice(0).map(({ paths }) => paths.length);
  };
  expect(await start(before)).toEqual([1]);
  expect(await start(before)).toEqual([]);
  expect(await start(`# A note.\n${before.replace("alpine", "alpine:3.22")}`)).toEqual([]);
  expect(await start(after)).toEqual([1]);
  // Both are approved now, so going back asks nothing.
  expect(await start(before)).toEqual([]);
});

test("moving a step or adding one asks only about a step that is new", async () => {
  const hosted = (...commands: string[]) =>
    app(
      {},
      {
        tooling: { leaf: { service: ":host", cmd: "echo leaf" } },
        events: { "post-start": [...commands.map((cmd) => ({ cmd, service: ":host" })), { task: "leaf" }] },
      },
    );
  const { questions, decide } = person();
  const machine = makeMachine(project, { decide });
  for (const [landofile, asks] of [
    [hosted("echo one", "echo two"), [["0", "1", "2"]]],
    [hosted("echo two", "echo one"), []],
    [hosted("echo two", "echo new", "echo one"), [["1"]]],
    // A branch without the new step, and back.
    [hosted("echo one", "echo two"), []],
    [hosted("echo two", "echo new", "echo one"), []],
  ] as const) {
    await Bun.write(join(project, ".lando.yml"), landofile);
    const { refused } = await machine.start();
    expect(refused).toEqual([]);
    expect(questions.splice(0).map(({ paths }) => paths)).toEqual(
      asks.map((indexes) => indexes.map((index) => `events.post-start.${index}`)),
    );
  }
});

test("a link behind a device or a mount that leads somewhere else asks again", async () => {
  const link = join(temp, "device");
  await Bun.write(
    join(project, ".lando.yml"),
    app({ devices: [`${link}:/dev/one`], mounts: [`${join(temp, "folder")}:/folder`] }),
  );
  const { questions, decide } = person();
  const machine = makeMachine(project, { decide });
  await mkdir(join(temp, "other"));
  for (const [device, folder, asks] of [
    ["/dev/null", "outside", [["services.web.devices", "services.web.mounts.0"]]],
    ["/dev/null", "other", [["services.web.mounts.0"]]],
    ["/dev/zero", "other", [["services.web.devices"]]],
  ] as const) {
    for (const [at, target] of [
      [link, device],
      [join(temp, "folder"), join(temp, folder)],
    ] as const) {
      await rm(at, { force: true });
      await symlink(target, at);
    }
    await machine.start();
    expect(questions.splice(0).map(({ paths }) => [...paths].sort())).toEqual(
      asks.map((paths) => [...paths]),
    );
  }
});

/** Everything below reaches this computer only after the question, and only a run can notice that. */
const steps = {
  "pre-start": [{ cmd: "echo step", service: ":host" }],
  "post-start": [{ task: "greet" }],
  "post-stop": [{ lando: "db:import", flags: { service: "web" }, args: { file: "dump.sql" } }],
};
const withSteps = async () => {
  await Bun.write(join(project, ".lando.yml"), app(broad, { events: steps }));
  await Bun.write(join(project, ".lando/scripts/greet.bun.sh"), "echo hello\n");
  for (const folder of ["outside", "app"]) await Bun.write(join(temp, folder, "real.sql"), folder);
  await symlink(join(temp, "outside", "real.sql"), join(project, "dump.sql"));
};

test.each([
  ["a person who says yes to everything", {}],
  ["--trust-project", { trustsProject: true }],
])("a start that never asked runs no step, even with %s", async (_who, options) => {
  await withSteps();
  const { questions, decide } = person();
  const machine = makeMachine(project, { decide, skipsGate: true, ...options });
  const { refused } = await machine.start();
  expect(refused.map((refusal) => refusal.split(": asks for ")[0]).sort()).toEqual([
    "post-start:0",
    "post-stop:0",
    "pre-start:0",
  ]);
  expect({ ran: machine.everything, questions, approved: await machine.approved() }).toEqual({
    ran: [],
    questions: [],
    approved: [],
  });
});

test.each([
  ["a person who says yes to everything", {}, 1],
  ["--trust-project", { trustsProject: true }, 0],
])("a step that changed after the question does not run, even with %s", async (_who, options, asked) => {
  await withSteps();
  const { questions, decide } = person();
  const machine = makeMachine(project, {
    decide,
    ...options,
    meanwhile: async () => {
      await Bun.write(join(project, ".lando/scripts/greet.bun.sh"), "echo something else\n");
      await rm(join(project, "dump.sql"));
      await symlink("/etc/hostname", join(project, "dump.sql"));
    },
  });
  const { refused, host } = await machine.start();
  expect(refused).toEqual(["post-start:0: asks for ", "post-stop:0: asks for events.post-stop.0"]);
  expect({ host, asked: questions.length }).toEqual({ host: ["echo step"], asked });
});

describe("a task that uses this computer and a container", () => {
  const region = "ASK_ONCE_REGION";
  beforeEach(() => {
    process.env[region] = "north";
  });
  afterEach(() => {
    delete process.env[region];
  });
  const container = { service: "web", cmd: "echo {{ env.ASK_ONCE_REGION }}" };
  test.each([
    [
      "a variable",
      { ...container, vars: { v: { sh: "echo v", service: ":host" } } },
      {},
      "tooling.mixed.vars.v.sh",
    ],
    [
      "a step",
      { service: "web", cmds: [{ cmd: "echo h", service: ":host" }, container.cmd] },
      {},
      "tooling.mixed.cmds.0",
    ],
    ["a hook", container, { "pre-mixed": [{ cmd: "echo h", service: ":host" }] }, "events.pre-mixed.0"],
    [
      "an input",
      {
        flags: { on: { default: ":host" } },
        cmds: [
          { cmd: "echo h", service: "{{ flags.on }}" },
          { service: "web", cmd: container.cmd },
        ],
      },
      {},
      "tooling.mixed.cmds.0",
    ],
  ])(
    "%s on the host is in the same question as the container's variables",
    async (_label, task, events, host) => {
      await Bun.write(join(project, ".lando.yml"), app({}, { tooling: { mixed: task }, events }));
      const { questions, decide } = person();
      const approved = await makeMachine(project, { decide, skipsGate: true }).start(["mixed"], {
        events: false,
      });
      expect(approved.refused).toEqual([]);
      expect(approved.host).toHaveLength(1);
      expect(questions).toHaveLength(1);
      expect(questions[0]?.paths).toHaveLength(2);
      expect(questions[0]?.paths).toContain(host);
      expect(questions[0]?.text).toContain(`Read ${region} from your environment`);

      const script = person(false);
      const refused = await makeMachine(project, { decide: script.decide, skipsGate: true }).start(
        ["mixed"],
        {
          events: false,
        },
      );
      expect(refused.host).toEqual([]);
      expect(refused.asked).toHaveLength(2);
      expect(refused.asked).toContain(host);
    },
  );
});
