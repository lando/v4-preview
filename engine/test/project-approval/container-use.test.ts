import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { itemPath, makeMachine } from "./machine.ts";

const REGION = "CONTAINER_USE_REGION";
const given = { [REGION]: "north", LANDO_SECRET_TASK: "example", LANDO_SECRET_DB: "example" };
let project: string;
beforeEach(async () => {
  project = await realpath(await mkdtemp(join(tmpdir(), "lando-container-use-")));
  Object.assign(process.env, given);
});
afterEach(async () => {
  for (const name of Object.keys(given)) delete process.env[name];
  await rm(project, { recursive: true, force: true });
});

const read = `{{ env.${REGION} }}`;
const web = { type: "compose", image: "alpine", home: false };
const reading = { services: { web: { ...web, environment: { REGION: read } } } };
const variable = "services.web.environment.REGION";
const task = (rest: object) => ({ tooling: { check: { service: "web", cmd: "echo check", ...rest } } });
const plain = task({});

/** What `lando check` asks about in a project that was never approved. */
const questionsOf = async (landofile: object | string) => {
  await Bun.write(
    join(project, ".lando.yml"),
    typeof landofile === "string"
      ? landofile
      : Bun.YAML.stringify({ name: "container-use", ...landofile }, null, 2),
  );
  const questions: string[][] = [];
  const machine = makeMachine(project, {
    skipsGate: true,
    decide: ({ items }) => {
      questions.push(items.map(itemPath).sort());
      return Effect.succeed(true);
    },
  });
  const { refused, containers } = await machine.start(["check"], { events: false });
  expect({ refused, ran: containers.length > 0 }).toEqual({ refused: [], ran: true });
  return questions;
};

const postgres = (creds: object) => ({
  services: { web: { type: "postgres", creds } },
  events: { "pre-check": [{ task: "psql" }] },
  ...plain,
});
const hooked = (events: object, tooling: object = {}) => ({
  ...reading,
  tooling: { ...plain.tooling, ...tooling },
  events,
});
const other = (rest: object) => ({ other: { service: "web", cmd: "echo other", ...rest } });

test.each<[string, object | string]>([
  ["uses nothing", { ...reading, ...plain }],
  [
    "reads a variable that is not set",
    { ...reading, ...task({ cmd: "echo {{ default(env.CONTAINER_USE_UNSET, 'none') }}" }) },
  ],
  ["reads a harmless variable", { ...reading, ...task({ env: { HOME_OF: "{{ env.HOME }}" } }) }],
  [
    "names the project, which takes its name from a variable",
    { ...reading, ...task({ cmd: "echo {{ app.name }}" }), name: read },
  ],
  [
    "reads a service in a project whose services hold no such value",
    {
      services: { web: { ...web, environment: { HOME_OF: "{{ env.HOME }}" } }, db: { type: "postgres" } },
      tooling: { ...task({ cmd: "echo {{ services.db.port }}" }).tooling, ...other({ cmd: `echo ${read}` }) },
    },
  ],
  [
    "is the database client of a service without such a credential",
    {
      ...postgres({ user: "shopper" }),
      services: {
        ...reading.services,
        db: { type: "postgres", creds: { user: "shopper" } },
      },
    },
  ],
  [
    "has hooks that use nothing",
    hooked({ "pre-check": [{ cmd: "echo hook" }, { lando: "app:other" }] }, other({})),
  ],
  [
    "has a hook that runs a Lando command without it",
    hooked({ "pre-check": [{ lando: "app:exec", args: { service: "web" }, raw: ["echo", "hook"] }] }),
  ],
  [
    "has its own value for a default that reads it",
    {
      ...reading,
      toolingDefaults: { env: { REGION: read } },
      tooling: { check: { service: "web", cmd: "echo check", env: { REGION: "own" } } },
    },
  ],
])("a container task that %s asks nothing", async (_name, landofile) => {
  expect(await questionsOf(landofile)).toEqual([]);
});

test.each([
  ["a page", { pages: { admin: read } }, "pages.admin"],
  ["a page's path", { pages: { admin: { service: "web", path: read } } }, "pages.admin.path"],
  [
    "a route, which it is treated like",
    { services: { web: { ...web, endpoints: ["http:80"], routes: [`${read}.lndo.site`] } } },
    "services.web.routes.0",
  ],
])("planning a project whose variable is read in %s asks first", async (_name, landofile, path) => {
  await Bun.write(
    join(project, ".lando.yml"),
    Bun.YAML.stringify({ name: "container-use", services: { web }, ...landofile }, null, 2),
  );
  const questions: string[][] = [];
  const machine = makeMachine(project, {
    decide: ({ items }) => {
      questions.push(items.map((item) => `${item.kind} ${itemPath(item)}`));
      return Effect.succeed(true);
    },
  });
  await machine.start([], { events: false });
  expect(questions).toEqual([[`environment ${path}`]]);
});

test.each<[string, object | string, readonly string[]]>([
  ["reads the variable", { ...reading, ...task({ cmd: `echo ${read}` }) }, [variable]],
  ["is given the variable", { ...reading, ...task({ env: { A: read } }) }, [variable]],
  ["keeps it in a variable of its own", { ...reading, ...task({ vars: { a: read } }) }, [variable]],
  [
    "is given it by the defaults of every task",
    { ...reading, ...plain, toolingDefaults: { env: { A: read } } },
    [variable],
  ],
  [
    "computes the name",
    { ...reading, ...task({ cmd: "echo {{ env[default(env.CONTAINER_USE_UNSET, 'HOME')] }}" }) },
    ["tooling.check.cmd"],
  ],
  [
    "holds a secret reference",
    { ...reading, ...task({ cmd: "echo ${secret:TASK}" }) },
    [variable, "tooling.check.cmd"],
  ],
  [
    "is given a secret reference",
    { ...reading, ...task({ env: { A: "${secret:TASK}" } }) },
    [variable, "tooling.check.env.A"],
  ],
  [
    "reads a service that holds the variable",
    {
      services: { db: { type: "postgres", creds: { user: read } }, web },
      ...task({ cmd: "echo {{ services.db.creds.user }}" }),
    },
    ["services.db.creds.user"],
  ],
  [
    "reads a service that holds a secret reference",
    {
      services: { db: { type: "postgres", creds: { password: "${secret:DB}" } }, web },
      ...task({ env: { A: "{{ services.db.creds.password }}" } }),
    },
    ["services.db.creds.password"],
  ],
  [
    "is a hook away from a database client with a secret password",
    postgres({ password: "${secret:DB}" }),
    ["services.web.creds.password"],
  ],
  [
    "is a hook away from a database client with a password from the variable",
    postgres({ password: read }),
    ["services.web.creds.password"],
  ],
  [
    "stands in a file whose template read the variable",
    `template: lando
name: container-use
services:
  web: { type: compose, image: alpine, home: false }
tooling:
  check: { service: web, cmd: "echo {{ env.${REGION} }}" }
`,
    ["template"],
  ],
  [
    "has a hook in a container that reads it",
    hooked({ "post-check": [{ cmd: `echo ${read}`, service: "web" }] }),
    [variable],
  ],
  [
    "has a hook whose task reads it",
    hooked({ "pre-check": [{ task: "other" }] }, other({ cmd: `echo ${read}` })),
    [variable],
  ],
  [
    "has a hook that passes it to a task",
    hooked({ "pre-check": [{ task: "other", vars: { a: read } }] }, other({ cmd: "echo {{ vars.a }}" })),
    [variable],
  ],
  [
    "has a hook that passes it to a Lando command",
    hooked({ "pre-check": [{ lando: "app:exec", args: { service: "web" }, raw: ["echo", read] }] }),
    [variable],
  ],
  [
    "has a hook whose task has a hook that reads it",
    hooked({ "pre-check": [{ lando: "app:other" }], "post-other": [{ cmd: `echo ${read}` }] }, other({})),
    [variable],
  ],
])("a container task that %s asks once about all that the project uses", async (_name, landofile, asked) => {
  expect(await questionsOf(landofile)).toEqual([[...asked]]);
});

test("a database client asks when the template of another file set the password of its service", async () => {
  await Bun.write(
    join(project, ".lando.local.yml"),
    `template: lando
services:
  web: { creds: { password: "{{ env.${REGION} }}" } }
`,
  );
  expect(await questionsOf(postgres({ user: "shopper" }))).toEqual([["template"]]);
});
