import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mountCandidateFiles } from "@lando/landofile/candidate-root";
import { ConfigLintResult, type ConfigLintSkip, GlobalConfig } from "@lando/sdk/schema";
import { CacheService, ConfigService, FileSystem, StateStore } from "@lando/sdk/services";
import { makeStateStore } from "@lando/state-store/service";
import { Effect, Layer, Schema, Stream } from "effect";
import { appConfigLint } from "../../src/operations/app-config-lint.ts";
import * as PluginRegistryLayer from "../../src/plugins/registry.ts";

let destination = "";
beforeEach(async () => {
  destination = await mkdtemp(join(tmpdir(), "lando-lint-candidate-destination-"));
});
afterEach(async () => {
  await rm(destination, { recursive: true, force: true });
});

const encoder = new TextEncoder();
const landofile =
  "name: demo\nservices:\n  web:\n    type: lando\n    image: busybox:1.37\n    env_file: [.env]\n";
const script = "# ---\n# service: web\n# ---\necho hi\n";

const store = makeStateStore({
  privateFileAccess: { enforce: async () => undefined, verify: async () => undefined },
});

/** Every durable-state bucket, plan-cache call, and host filesystem call the lint attempts. */
const recordingServices = (calls: string[]) =>
  Layer.mergeAll(
    Layer.succeed(
      StateStore,
      StateStore.of({
        open: (spec) => {
          calls.push(`state-store open ${JSON.stringify(spec.root)} ${spec.key}`);
          return store.open(spec);
        },
        withLock: (key) => Effect.die(calls.push(`state-store lock ${key}`)),
      }),
    ),
    Layer.succeed(
      CacheService,
      CacheService.of({
        read: () => Effect.die(calls.push("cache read")),
        write: () => Effect.die(calls.push("cache write")),
        writeAtomic: () => Effect.die(calls.push("cache writeAtomic")),
        invalidate: () => Effect.die(calls.push("cache invalidate")),
      }),
    ),
    Layer.succeed(
      FileSystem,
      FileSystem.of({
        read: (path) => Stream.die(calls.push(`read ${path}`)),
        readText: (path) => Effect.die(calls.push(`readText ${path}`)),
        readFile: (path) => Effect.die(calls.push(`readFile ${path}`)),
        exists: (path) => Effect.die(calls.push(`exists ${path}`)),
        stat: (path) => Effect.die(calls.push(`stat ${path}`)),
        lstat: (path) => Effect.die(calls.push(`lstat ${path}`)),
        readDir: (path) => Effect.die(calls.push(`readDir ${path}`)),
        write: (path) => Effect.die(calls.push(`write ${path}`)),
        append: (path) => Effect.die(calls.push(`append ${path}`)),
        writeAtomic: (path) => Effect.die(calls.push(`writeAtomic ${path}`)),
        writeFile: (path) => Effect.die(calls.push(`writeFile ${path}`)),
        mkdir: (path) => Effect.die(calls.push(`mkdir ${path}`)),
        remove: (path) => Effect.die(calls.push(`remove ${path}`)),
      }),
    ),
    PluginRegistryLayer.layer,
  );

/** The host's global config, with outside-root loads allowed. */
const allowingOutsideLoads = () => {
  const config = Schema.decodeUnknownSync(GlobalConfig)({ landofileLoad: { allowOutsideRoot: true } });
  return Layer.succeed(
    ConfigService,
    ConfigService.of({
      load: Effect.succeed(config),
      get: <K extends keyof GlobalConfig>(key: K) => Effect.succeed(config[key]),
    }),
  );
};

const lintCandidate = (files: Record<string, string>, calls: string[] = [], host = Layer.empty) =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const root = yield* mountCandidateFiles(
          new Map(Object.entries(files).map(([path, text]) => [path, encoder.encode(text)])),
        );
        const result = yield* appConfigLint({
          candidate: {
            landofile: {
              appRoot: root,
              targetFile: join(root, ".lando.yml"),
              content: files[".lando.yml"] ?? "",
            },
            destination,
            dataName: "demo",
          },
        });
        return { root, result };
      }),
    ).pipe(Effect.provide(Layer.merge(recordingServices(calls), host))),
  );

test("env files and .bun.sh scripts are read from the candidate files, never from the destination", async () => {
  await writeFile(join(destination, ".env"), "BROKEN LINE\n");
  await mkdir(join(destination, ".lando", "scripts"), { recursive: true });
  await writeFile(join(destination, ".lando", "scripts", "other.bun.sh"), script);

  const { root, result } = await lintCandidate({
    ".lando.yml": landofile,
    ".env": "KEY=value\n",
    ".lando/scripts/hi.bun.sh": script,
  });

  expect(result.violations).toContainEqual(
    expect.objectContaining({
      rule: "script.front-matter",
      source: { layer: "script", file: join(root, ".lando", "scripts", "hi.bun.sh"), path: ["service"] },
    }),
  );
  expect(result.violations.filter(({ rule }) => rule.startsWith("env-file."))).toEqual([]);
  expect(
    new Set(result.violations.flatMap(({ source }) => (source?.layer === "script" ? [source.file] : []))),
  ).toEqual(new Set([join(root, ".lando", "scripts", "hi.bun.sh")]));
});

test("an env file the candidate does not ship is missing, whatever the destination holds", async () => {
  await writeFile(join(destination, ".env"), "KEY=value\n");

  const { result } = await lintCandidate({ ".lando.yml": landofile });

  expect(result.violations).toContainEqual(
    expect.objectContaining({ rule: "env-file.read", path: ["services", "web", "env_file", 0] }),
  );
});

test("a candidate lint reads no installed app record or plan cache and writes nothing", async () => {
  const calls: string[] = [];

  const { result } = await lintCandidate({ ".lando.yml": landofile, ".env": "KEY=value\n" }, calls);

  expect(result).toMatchObject({ app: "demo", valid: true });
  expect(result.skipped ?? []).toEqual([]);
  expect(calls).toEqual([]);
  expect(await readdir(destination)).toEqual([]);
});

test("an env file whose path only service resolution computes is unavailable when it lands outside", async () => {
  // Given a service env file whose absolute path reads another service's port
  await writeFile(join(destination, "8080.env"), "BROKEN LINE\n");
  const calls: string[] = [];

  // When the candidate is linted
  const { result } = await lintCandidate(
    {
      ".lando.yml": `name: demo\nservices:\n  db:\n    type: lando\n    image: busybox:1.37\n    port: 8080\n  web:\n    type: lando\n    image: busybox:1.37\n    env_file: ["${destination}/{{ services.db.port }}.env"]\n`,
    },
    calls,
  );

  // Then the materialized path is skipped as unavailable, not reported as an unreadable file
  expect(result.violations.filter(({ severity }) => severity === "error")).toEqual([]);
  expect(result.skipped).toEqual([
    expect.objectContaining({
      stage: "resolve",
      reason: "unavailable",
      path: ["services", "web"],
      source: expect.objectContaining({ path: ["services", "web", "env_file", 0] }),
    }),
    expect.objectContaining({ stage: "planning", reason: "unavailable" }),
  ]);
  expect(calls).toEqual([]);
});

test("an include the candidate cannot read leaves final planning unchecked as well", async () => {
  const { result } = await lintCandidate({ ".lando.yml": "name: demo\nincludes:\n  - user:profile.yml\n" });

  expect(result.skipped?.map(({ stage, reason }) => [stage, reason])).toEqual([
    ["effective", "unavailable"],
    ["planning", "unavailable"],
  ]);
});

const service = (extra = "") => `services:\n  web:\n    type: lando\n    image: busybox:1.37\n${extra}`;
/** The skips that name what was not read, as opposed to the stage summaries that follow them. */
const isPlanningSummary = ({ stage, path, message }: ConfigLintSkip) =>
  stage === "planning" && path === undefined && message.startsWith("Final planning did not run");
const pathSkips = (skipped: readonly ConfigLintSkip[] | undefined) =>
  (skipped ?? []).filter((skip) => skip.reason === "unavailable" && !isPlanningSummary(skip));

/** Why final planning did not run, from its stage summary; undefined when it ran. */
const planningReason = (skipped: readonly ConfigLintSkip[] | undefined) =>
  (skipped ?? []).find(isPlanningSummary)?.reason;

test.each<{
  readonly name: string;
  readonly files: (outside: string) => Record<string, string>;
  /** Distinct outside paths the candidate reaches. */
  readonly paths: number;
  /** Why final planning did not run; absent when it ran. */
  readonly planning: ConfigLintSkip["reason"] | undefined;
  readonly host?: () => Layer.Layer<ConfigService>;
}>([
  {
    name: "serviceDefaults and a service env file together",
    files: (outside) => ({
      ".lando.yml": `name: demo\nserviceDefaults:\n  env_file: [${outside}/shared.env]\n${service(`    env_file: [${outside}/web.env]\n`)}`,
    }),
    paths: 2,
    planning: "unavailable" as const,
  },
  {
    name: "a service env file",
    files: (outside) => ({ ".lando.yml": `name: demo\n${service(`    env_file: [${outside}/web.env]\n`)}` }),
    paths: 1,
    planning: "unavailable" as const,
  },
  {
    name: "a build folder outside the candidate",
    files: (outside) => ({
      ".lando.yml": `name: demo\nservices:\n  web:\n    type: compose\n    build: ${JSON.stringify(outside)}\n`,
    }),
    paths: 1,
    planning: undefined,
  },
  ...(
    [
      ["an absolute", (outside: string) => `${outside}/host.conf`],
      ["a home-relative", () => "~/lando-candidate-host.conf"],
    ] as const
  ).map(([kind, file]) => ({
    name: `${kind} Compose configs file`,
    files: (outside: string) => ({
      ".lando.yml": `name: demo\nconfigs:\n  app:\n    file: "${file(outside)}"\n${service("    configs: [app]\n")}`,
    }),
    paths: 1,
    planning: "unavailable" as const,
  })),
  {
    name: "a .git gitfile pointing outside",
    files: (outside) => ({
      ".lando.yml": `name: demo\n${service()}`,
      ".git": `gitdir: ${outside}/repo/.git/worktrees/demo\n`,
    }),
    paths: 1,
    planning: undefined,
  },
  {
    name: "a user: include",
    files: () => ({ ".lando.yml": "name: demo\nincludes:\n  - user:profile.yml\n" }),
    paths: 1,
    planning: "unavailable" as const,
  },
  {
    name: "a load() outside that the host's policy allows",
    host: allowingOutsideLoads,
    files: (outside) => ({
      ".lando.yml": `name: demo\n${service(`    environment:\n      NOTE: "{{ load('${outside}/note.txt') }}"\n`)}`,
    }),
    paths: 1,
    planning: "unavailable" as const,
  },
])(
  "$name: no finding, partial coverage, one skip per path, no host read",
  async ({ files, paths, planning, host }) => {
    // Given readable host files at every outside path the candidate names
    for (const name of ["shared.env", "web.env", "fragment.yml", "note.txt"])
      await writeFile(join(destination, name), "BROKEN LINE\n");
    await writeFile(join(destination, "host.conf"), "host bytes\n");
    const calls: string[] = [];

    // When the candidate is linted
    const { result } = await lintCandidate(files(destination), calls, host?.());

    // Then nothing is a finding, coverage is partial with one skip per outside path, and the host
    // filesystem is never asked
    expect(result.violations).toEqual([]);
    expect(result.valid).toBe(true);
    expect(pathSkips(result.skipped)).toHaveLength(paths);
    expect(planningReason(result.skipped)).toBe(planning);
    expect(calls).toEqual([]);
  },
);

test("an include outside the app root is a finding, as it is for the initialized app", async () => {
  // Given an include no app may read: local includes stay inside the app root under every policy
  await writeFile(join(destination, "fragment.yml"), "services: {}\n");
  const calls: string[] = [];

  // When the candidate is linted
  const { result } = await lintCandidate(
    { ".lando.yml": `name: demo\nincludes:\n  - ${destination}/fragment.yml\n` },
    calls,
  );

  // Then the include is reported, and the host is still never read
  expect(result.violations).toContainEqual(
    expect.objectContaining({ rule: "landofile.load", path: ["includes", 0], severity: "error" }),
  );
  expect(calls).toEqual([]);
});

test("a finding whose text matches a refused read's message is still a finding", async () => {
  // Given a service type authored as the exact refusal message for another service's outside env file
  const outside = join(destination, "web.env");
  const refusal = `Candidate lint does not read ${outside}: it is outside the candidate.`;

  // When the candidate is linted
  const { result } = await lintCandidate({
    ".lando.yml": `name: demo\n${service(`    env_file: [${outside}]\n  db:\n    type: ${JSON.stringify(refusal)}\n`)}`,
  });

  // Then the unsupported type is reported: only a refusal's own failure, by identity, is unchecked
  expect(result.valid).toBe(false);
  expect(result.violations).toContainEqual(
    expect.objectContaining({ severity: "error", path: ["services", "db", "type"] }),
  );
});

test("overlapping candidate lints of the same outside load() each keep their own host policy", async () => {
  // Given two candidates mounted at once that load the same file outside them, one linted where the
  // host's policy allows outside loads and one where it forbids them
  const outside = join(destination, "note.txt");
  await writeFile(outside, "note\n");
  const landofile = `name: demo\n${service(`    environment:\n      NOTE: "{{ load('${outside}') }}"\n`)}`;
  const lint = (root: string) =>
    appConfigLint({
      candidate: {
        landofile: { appRoot: root, targetFile: join(root, ".lando.yml"), content: landofile },
        destination,
        dataName: "demo",
      },
    });
  const files = new Map([[".lando.yml", encoder.encode(landofile)]]);

  // When the allowing lint runs first and the forbidding one runs while its candidate is still mounted
  const [allowed, forbidden] = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const first = yield* mountCandidateFiles(files);
        const second = yield* mountCandidateFiles(files);
        const allowing = yield* lint(first).pipe(Effect.provide(allowingOutsideLoads()));
        const forbidding = yield* lint(second);
        return [allowing, forbidding] as const;
      }),
    ).pipe(Effect.provide(recordingServices([]))),
  );

  // Then the allowing lint skips the file and the forbidding lint reports it
  expect(allowed.violations).toEqual([]);
  expect(pathSkips(allowed.skipped)).toHaveLength(1);
  expect(forbidden.valid).toBe(false);
  expect(forbidden.violations).toContainEqual(
    expect.objectContaining({ reason: "LandofileLoadOutsideRootError", severity: "error" }),
  );
});

test("a seccomp profile is read from the candidate files, and one outside them is not checked", async () => {
  const outside = join(destination, "outside.json");
  const { result } = await lintCandidate({
    ".lando.yml": `name: demo
services:
  shipped:
    type: compose
    image: busybox:1.37
    security_opt: ["seccomp:./web.json"]
  forgotten:
    type: compose
    image: busybox:1.37
    security_opt: ["seccomp:./missing.json"]
  elsewhere:
    type: compose
    image: busybox:1.37
    security_opt: [${JSON.stringify(`seccomp:${outside}`)}]
`,
    "web.json": '{ "defaultAction": "SCMP_ACT_ERRNO" }',
  });

  expect(result.violations.filter(({ severity }) => severity === "error").map(({ path }) => path)).toEqual([
    ["services", "forgotten", "security_opt", 0],
  ]);
  expect(pathSkips(result.skipped).map(({ source }) => source?.path)).toEqual([
    ["services", "elsewhere", "security_opt", 0],
  ]);
});

const outsideEnvServices = (count: number, file: (index: number) => string) =>
  Array.from(
    { length: count },
    (_, index) => `  s${index}:\n    type: lando\n    image: busybox:1.37\n    env_file: [${file(index)}]\n`,
  ).join("");
const summaries = (skipped: readonly ConfigLintSkip[] | undefined) =>
  (skipped ?? []).flatMap(({ message }) => {
    const counted = /^(\d+) more entries were unavailable\.$/u.exec(message);
    return counted === null ? [] : [Number(counted[1])];
  });

test("refused reads past the skip bound collapse once into one summary with the true count", async () => {
  // Given 150 services, each naming a different file outside the candidate
  const { result } = await lintCandidate({
    ".lando.yml": `name: demo\nservices:\n${outsideEnvServices(150, (index) => join(destination, `${index}.env`))}`,
  });

  // Then the list fits the schema, and the one summary counts every entry it leaves out
  expect(Schema.is(ConfigLintResult)(result)).toBe(true);
  expect(result.skipped).toHaveLength(101);
  expect(summaries(result.skipped)).toEqual([150 - 99]);
});

test("one outside file several services name is one skip", async () => {
  const { result } = await lintCandidate({
    ".lando.yml": `name: demo\nservices:\n${outsideEnvServices(2, () => join(destination, "shared.env"))}`,
  });

  expect(result.violations).toEqual([]);
  expect(pathSkips(result.skipped)).toHaveLength(1);
});

test("an expression abort beside 100 refused reads stays within the schema", async () => {
  // Given a shared env file and 100 service env files outside the candidate, and a tooling
  // command whose expression aborts resolution
  const { result } = await lintCandidate({
    ".lando.yml": `name: demo\nserviceDefaults:\n  env_file: [${join(destination, "shared.env")}]\nservices:\n${outsideEnvServices(100, (index) => join(destination, `${index}.env`))}tooling:\n  broken:\n    cmd: "echo {{ services.missing.port }}"\n`,
  });

  // Then both stage summaries fit beside the bounded entries, and the summary counts the rest
  expect(Schema.is(ConfigLintResult)(result)).toBe(true);
  expect(result.skipped).toHaveLength(101);
  expect(result.skipped?.slice(-2).map(({ reason }) => reason)).toEqual(["earlier-errors", "earlier-errors"]);
  expect(summaries(result.skipped)).toEqual([101 - 98]);
});

test("omissions from loading and from resolution are counted together, not re-bounded", async () => {
  // Given more refused loads than the bound, which the host's policy allows, beside a shared env file
  // and 30 service env files outside the candidate
  const loads = Array.from(
    { length: 120 },
    (_, index) =>
      `  l${index}:\n    type: lando\n    image: busybox:1.37\n    environment:\n      NOTE: "{{ load('${join(destination, `${index}.txt`)}') }}"\n`,
  ).join("");
  const { result } = await lintCandidate(
    {
      ".lando.yml": `name: demo\nserviceDefaults:\n  env_file: [${join(destination, "shared.env")}]\nservices:\n${loads}${outsideEnvServices(30, (index) => join(destination, `${index}.env`))}`,
    },
    [],
    allowingOutsideLoads(),
  );

  // Then one summary counts every omission past the bound, whichever stage found it
  expect(Schema.is(ConfigLintResult)(result)).toBe(true);
  expect(result.violations).toEqual([]);
  expect(result.skipped).toHaveLength(101);
  expect(summaries(result.skipped)).toEqual([151 - 99]);
});

test("an invalid user: include is the error it is for the initialized app, not a skip", async () => {
  const { result } = await lintCandidate({ ".lando.yml": "name: demo\nincludes:\n  - user:profile.txt\n" });

  expect(result.valid).toBe(false);
  expect(result.violations).toContainEqual(
    expect.objectContaining({ rule: "landofile.load", path: ["includes", 0], severity: "error" }),
  );
  expect(pathSkips(result.skipped)).toEqual([]);
});

test("one user: profile two fragments include is one skip", async () => {
  const { result } = await lintCandidate({
    ".lando.yml": "name: demo\nincludes:\n  - ./a.yml\n  - ./b.yml\n",
    "a.yml": "includes:\n  - user:profile.yml\n",
    "b.yml": "includes:\n  - user:./profile.yml\n",
  });

  expect(result.violations).toEqual([]);
  expect(pathSkips(result.skipped)).toHaveLength(1);
});

test("a real load failure beside an unread user: include is the reason planning did not run", async () => {
  // Given a user: include the candidate cannot read and a local include it does not ship
  const { result } = await lintCandidate({
    ".lando.yml": "name: demo\nincludes:\n  - user:profile.yml\n  - ./missing.yml\n",
  });

  // Then the missing include is a finding and its load failure, not the unread profile, explains
  // why planning did not run
  expect(result.valid).toBe(false);
  expect(result.violations).toContainEqual(
    expect.objectContaining({ rule: "landofile.load", severity: "error" }),
  );
  expect(result.skipped).toContainEqual(expect.objectContaining({ reason: "load-failure" }));
  expect(planningReason(result.skipped)).toBeUndefined();
});

test("an expression abort on a diagnostic Landofile reports one planning reason", async () => {
  // Given a load that fails (a missing load() file) and a tooling expression that aborts resolution
  const { result } = await lintCandidate({
    ".lando.yml": `name: demo\n${service(`    environment:\n      NOTE: "{{ load('./missing.txt') }}"\n`)}tooling:\n  broken:\n    cmd: "echo {{ services.missing.port }}"\n`,
  });

  // Then the findings stop planning once, on the diagnostic document, beside the aborted expression
  expect(result.valid).toBe(false);
  expect(result.skipped?.filter(({ stage }) => stage === "planning")).toEqual([
    expect.objectContaining({ reason: "diagnostic-document" }),
  ]);
  expect(result.skipped?.filter(({ reason }) => reason === "load-failure")).toEqual([]);
});
