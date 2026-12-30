import { expect } from "bun:test";
import { mkdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import type { ScenarioContext } from "@lando/core/testing";
import { Effect } from "effect";
import type { GuideCase } from "../../../scripts/guides/guide-case.ts";

const MODES = ["full", "baked", "cwd"] as const;

const approvals = (context: ScenarioContext) =>
  Effect.promise(() => readFile(join(context.testDir, "host", "config", "host-approvals.json"), "utf8"));

const runJson = Effect.fnUntraced(function* (context: ScenarioContext, args: readonly string[], cwd: string) {
  const { exitCode, stdout } = yield* context.runCli(["lando", ...args, "--format=json"], { cwd });
  return { exitCode, stdout, envelope: JSON.parse(stdout.trim().split("\n").at(-1) ?? "") };
});

/** Approve an unrelated app, so the approval file exists before a fork could change it. */
const approveAnotherApp = Effect.fnUntraced(function* (context: ScenarioContext) {
  const cwd = join(context.testDir, "another");
  yield* Effect.promise(() => Bun.write(join(cwd, ".lando.ts"), 'export default { name: "another" };\n'));
  const trust = yield* runJson(context, ["app:trust"], cwd);
  expect(trust.exitCode, trust.stdout).toBe(0);
  return yield* approvals(context);
});

const destroyFork = Effect.fnUntraced(function* (context: ScenarioContext, id: string, cwd: string) {
  const destroyed = yield* runJson(context, ["scratch:destroy", id, "--yes"], cwd);
  expect(destroyed.exitCode, destroyed.stdout).toBe(0);
});

const refusesAccess = (stdout: string) => expect(stdout).toContain("HostApprovalRequiredError");

const typeScriptApp = (shared: string) =>
  `export default {
  name: "trusted-fork",
  router: { enabled: false },
  services: {
    web: {
      type: "compose",
      image: "alpine",
      volumes: [{ type: "bind", source: ${JSON.stringify(shared)}, target: "/shared" }],
    },
  },
};
`;

export const cases: readonly GuideCase[] = [
  {
    id: "full-fork-reads-the-source-apps-outside-inputs",
    reason:
      "A full fork uses the app's saved approval for the secret, env files, seccomp profile, and image build folders it reads (#4202)",
    tags: ["scratch", "approval"],
    layer: "scenario",
    timeout: 120_000,
    run: (context) =>
      Effect.gen(function* () {
        const app = join(context.testDir, "app");
        const shared = join(context.testDir, "shared");
        const file = join(app, ".lando.yml");
        yield* Effect.promise(async () => {
          await Bun.write(join(shared, "token"), "fixture-token\n");
          await Bun.write(join(shared, "all.env"), "SHARED_INPUT=1\n");
          await Bun.write(join(shared, "web.env"), "WEB_INPUT=1\n");
          await Bun.write(join(shared, "profile.json"), '{"defaultAction":"SCMP_ACT_ALLOW"}\n');
          await Bun.write(join(shared, "Dockerfile"), "FROM alpine:3.22\n");
          await Bun.write(join(shared, "nested", "Dockerfile"), "FROM alpine:3.22\n");
          await Bun.write(
            file,
            `name: fork-outside-inputs
router: { enabled: false }
serviceDefaults:
  env_file: ../shared/all.env
services:
  web:
    type: compose
    build: ../shared
    secrets: [token]
    env_file: ../shared/web.env
    security_opt: ["seccomp:../shared/profile.json"]
  worker:
    type: compose
    build:
      context: "../shared/{{ router.defaultDomain != '' ? 'nested' : 'absent' }}"
secrets:
  token:
    file: ../shared/token
`,
          );
        });

        const args = ["scratch:start", "--fork", "--detach"];
        const refused = yield* runJson(context, args, app);
        expect(refused.exitCode, refused.stdout).toBe(1);
        const error = refused.envelope.error.cause;
        expect(error).toMatchObject({ _tag: "HostApprovalRequiredError", appRoot: app });
        expect(error.items).toHaveLength(6);
        for (const name of ["token", "all.env", "web.env"]) {
          expect(error.items).toContainEqual(
            expect.objectContaining({
              file,
              outside: [{ path: join(shared, name), leadsTo: { kind: "path", target: join(shared, name) } }],
            }),
          );
        }
        expect(error.items).toContainEqual(
          expect.objectContaining({
            kind: "container-security",
            file,
            path: ["services", "web", "security_opt"],
            detail: expect.arrayContaining([expect.stringContaining(join(shared, "profile.json"))]),
          }),
        );
        for (const service of ["web", "worker"]) {
          const target = service === "web" ? shared : join(shared, "nested");
          expect(error.items).toContainEqual(
            expect.objectContaining({
              kind: "build-context",
              file,
              path:
                service === "web" ? ["services", "web", "build"] : ["services", "worker", "build", "context"],
              outside: [{ path: target, leadsTo: { kind: "path", target } }],
            }),
          );
        }

        const trust = yield* runJson(context, ["app:trust"], app);
        expect(trust.exitCode, trust.stdout).toBe(0);
        const saved = yield* approvals(context);
        const fork = yield* runJson(context, args, app);
        expect(fork.exitCode, fork.stdout).toBe(0);
        yield* destroyFork(context, fork.envelope.result.handle.id, app);
        expect(yield* approvals(context)).toBe(saved);

        const profile = join(shared, "profile.json");
        yield* Effect.promise(() => Bun.write(profile, "{}\n"));
        const invalid = yield* runJson(context, args, app);
        expect(invalid.exitCode, invalid.stdout).toBe(1);
        expect(invalid.envelope.error.cause).toMatchObject({
          _tag: "LandofileValidationError",
          file,
          issues: [{ message: expect.stringContaining(profile) }],
        });
      }),
  },
  {
    id: "fork-uses-the-approval-of-its-app",
    reason:
      "A fork of an unapproved app names that app and the command that fixes it, --trust-project approves one fork, and app:trust approves every fork (#4136)",
    tags: ["scratch", "approval"],
    layer: "scenario",
    timeout: 120_000,
    run: (context) =>
      Effect.gen(function* () {
        const app = join(context.testDir, "app");
        const shared = join(context.testDir, "outside", "shared");
        const landofile = join(app, ".lando.yml");
        yield* Effect.promise(async () => {
          await Bun.write(join(shared, "note.txt"), "shared-note\n");
          await Bun.write(
            landofile,
            `name: fork-approval
router:
  enabled: false
services:
  web:
    type: compose
    image: alpine
    volumes:
      - type: bind
        source: ${JSON.stringify(shared)}
        target: /shared
`,
          );
        });
        // From inside the app, and from elsewhere with `--source`.
        const starts = [
          { args: ["scratch:start", "--fork"], cwd: join(app) },
          { args: ["scratch:start", "--fork", "--source", "app"], cwd: context.testDir },
        ];
        const forked = Effect.fnUntraced(function* ({ args, cwd }: (typeof starts)[number], flags: string[]) {
          const { exitCode, stdout } = yield* context.runCli(
            ["lando", ...args, ...flags, "--detach", "--format=json"],
            { cwd },
          );
          expect(exitCode, stdout).toBe(0);
          const { id } = JSON.parse(stdout).result.handle;
          const destroyed = yield* context.runCli(["lando", "scratch:destroy", id, "--yes"], { cwd });
          expect(destroyed.exitCode, destroyed.stdout).toBe(0);
        });
        const refused = Effect.fnUntraced(function* ({ args, cwd }: (typeof starts)[number]) {
          const json = yield* context.runCli(["lando", ...args, "--detach", "--format=json"], { cwd });
          expect(json.exitCode, json.stdout).toBe(1);
          const { error } = JSON.parse(json.stdout);
          expect(error.message).toContain(app);
          expect(error.remediation).toContain(`\`lando app:trust\` in ${app}`);
          expect(json.stdout).toContain(JSON.stringify(landofile));
          const text = yield* context.runCli(["lando", ...args, "--detach"], { cwd });
          expect(text.exitCode).toBe(1);
          expect(`${text.stdout}${text.stderr}`).toContain(app);
        });
        for (const start of starts) {
          yield* refused(start);
          yield* forked(start, ["--trust-project"]);
          yield* refused(start);
        }
        const missing = yield* context.runCli(
          ["lando", "scratch:start", "--fork", "--source", "missing", "--trust-project", "--format=json"],
          { cwd: context.testDir },
        );
        expect(missing.exitCode).toBe(1);
        expect(JSON.parse(missing.stdout).error).toMatchObject({
          _tag: "ScratchAppError",
          operation: "acquire",
        });

        const trust = yield* context.runCli("lando app:trust --format=json", { cwd: app });
        expect(trust.exitCode, trust.stdout).toBe(0);
        for (const start of starts) yield* forked(start, []);
      }),
  },
  {
    id: "trusting-a-fork-saves-nothing",
    reason:
      "--trust-project approves one fork of a TypeScript app with a script and an outside mount, and leaves the saved approvals unchanged in every mode",
    tags: ["scratch", "approval"],
    layer: "scenario",
    timeout: 180_000,
    run: (context) =>
      Effect.gen(function* () {
        const app = join(context.testDir, "app");
        const shared = join(context.testDir, "outside", "shared");
        yield* Effect.promise(async () => {
          await mkdir(shared, { recursive: true });
          await Bun.write(join(app, ".lando.ts"), typeScriptApp(shared));
          await Bun.write(join(app, ".lando", "scripts", "hello.bun.sh"), "echo hello\n");
        });
        const saved = yield* approveAnotherApp(context);
        for (const mode of MODES) {
          const start = ["scratch:start", "--fork", `--isolate=${mode}`, "--detach"];
          const started = yield* runJson(context, [...start, "--trust-project"], app);
          expect(started.exitCode, `${mode}: ${started.stdout}`).toBe(0);
          expect(yield* approvals(context), mode).toBe(saved);
          yield* destroyFork(context, started.envelope.result.handle.id, app);
          refusesAccess((yield* runJson(context, start, app)).stdout);
          refusesAccess((yield* runJson(context, ["app:config"], app)).stdout);
          refusesAccess((yield* runJson(context, ["hello"], app)).stdout);
        }
        expect(yield* approvals(context)).toBe(saved);
      }),
  },
  {
    id: "trusting-a-fork-saves-no-git-credentials",
    reason:
      "--trust-project lets one fork use host Git credentials for a private include, and the next command in the app still asks",
    tags: ["scratch", "approval"],
    layer: "scenario",
    timeout: 180_000,
    run: (context) =>
      Effect.gen(function* () {
        const app = join(context.testDir, "app");
        yield* Effect.promise(() =>
          Bun.write(
            join(app, ".lando.yml"),
            `name: trusted-git-fork
includes:
  - source: git@git.invalid:team/private.git
    path: services.yml
`,
          ),
        );
        const saved = yield* approveAnotherApp(context);
        for (const mode of MODES) {
          const start = ["scratch:start", "--fork", `--isolate=${mode}`, "--detach"];
          refusesAccess((yield* runJson(context, start, app)).stdout);
          // The host does not exist, so a fork that may use the credentials fails at the connection.
          const trusted = yield* runJson(context, [...start, "--trust-project"], app);
          expect(trusted.stdout, mode).toContain("LandofileIncludeError");
          expect(trusted.stdout, mode).not.toContain("HostApprovalRequiredError");
          expect(yield* approvals(context), mode).toBe(saved);
          refusesAccess((yield* runJson(context, ["app:config"], app)).stdout);
        }
      }),
  },
  {
    id: "trusting-a-fork-skips-omitted-overrides",
    reason:
      "With --no-local-overrides, a TypeScript override the fork leaves out is not run, approved, or able to fail the fork",
    tags: ["scratch", "approval"],
    layer: "scenario",
    timeout: 180_000,
    run: (context) =>
      Effect.gen(function* () {
        const app = join(context.testDir, "app");
        const marker = join(context.testDir, "override-ran");
        const shared = join(context.testDir, "outside", "shared");
        yield* Effect.promise(async () => {
          await mkdir(shared, { recursive: true });
          await Bun.write(join(app, ".lando.ts"), typeScriptApp(shared));
        });
        const saved = yield* approveAnotherApp(context);
        const overrides = [
          `await Bun.write(${JSON.stringify(marker)}, "ran");\nexport default {};\n`,
          'import missing from "./missing.ts";\nexport default missing;\n',
        ];
        for (const override of overrides) {
          yield* Effect.promise(() => Bun.write(join(app, ".lando.local.ts"), override));
          for (const mode of MODES) {
            const args = ["scratch:start", "--fork", `--isolate=${mode}`, "--no-local-overrides", "--detach"];
            const started = yield* runJson(context, [...args, "--trust-project"], app);
            expect(started.exitCode, `${mode}: ${started.stdout}`).toBe(0);
            yield* destroyFork(context, started.envelope.result.handle.id, app);
            expect(yield* approvals(context), mode).toBe(saved);
          }
        }
        expect(
          yield* Effect.promise(() =>
            stat(marker).then(
              () => true,
              () => false,
            ),
          ),
        ).toBe(false);
      }),
  },
];
