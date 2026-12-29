import { expect } from "bun:test";
import { chmod } from "node:fs/promises";
import { join } from "node:path";
import type { ScenarioContext } from "@lando/core/testing";
import { Effect } from "effect";
import type { GuideCase } from "../../../scripts/guides/guide-case.ts";

const PROFILE =
  '{"defaultAction":"SCMP_ACT_ERRNO","syscalls":[{"names":["read"],"action":"SCMP_ACT_ALLOW"}]}';

/** An app with one Compose service, whose extra keys each case writes. */
const app = (name: string, web: string) =>
  `name: ${name}\nservices:\n  web:\n    type: compose\n    image: alpine:3.20\n${web}`;

const write = (context: ScenarioContext, path: string, content: string) =>
  Effect.promise(async () => {
    await Bun.write(join(context.testDir, path), content);
  });

/** Runs commands in the `project` folder of a scenario, which leaves room for folders beside it. */
const project = (context: ScenarioContext) => {
  const cwd = join(context.testDir, "project");
  const run = (command: string) => context.runCli(`lando ${command} --format=json`, { cwd });
  return {
    cwd,
    run,
    landofile: (content: string) => write(context, "project/.lando.yml", content),
    /** What lint reports, as `rule reason path`. */
    lint: Effect.map(run("app:config:lint"), ({ stdout }) => {
      const { valid, violations } = JSON.parse(stdout).result;
      return {
        valid,
        findings: violations.map(
          ({ rule, reason, path }: { rule: string; reason?: string; path: readonly string[] }) =>
            `${rule} ${reason ?? "-"} ${path.join(".")}`,
        ),
      };
    }),
    /** The settings `lando start` asks about, with those it marks as changed, or none when it starts. */
    start: (flags = "") =>
      Effect.map(run(`start${flags}`), ({ exitCode, stdout }) => {
        const { error } = JSON.parse(stdout.trim().split("\n").at(-1) ?? "").envelope;
        return {
          exitCode,
          error: error?._tag,
          asks: error?.items?.map(
            ({ path, changed }: { path: readonly string[]; changed?: true }) =>
              `${path.join(".")}${changed ? " changed" : ""}`,
          ),
        };
      }),
    trust: Effect.map(run("app:trust"), ({ exitCode, stdout }) => ({ exitCode, ...JSON.parse(stdout) })),
  };
};

const started = { exitCode: 0, error: undefined, asks: undefined };
const asks = (...settings: readonly string[]) => ({
  exitCode: 1,
  error: "HostApprovalRequiredError",
  asks: settings,
});

export const cases: readonly GuideCase[] = [
  {
    id: "environment-approval-follows-the-variable-name",
    reason:
      "A project needs approval for set host variables, not their values, harmless names, or fallbacks.",
    tags: ["approval", "environment"],
    layer: "scenario",
    timeout: 60000,
    run: (context) =>
      Effect.gen(function* () {
        const { cwd, landofile } = project(context);
        const run = (command: string, value?: string) =>
          context.runCli(`lando ${command} --format=json`, {
            cwd,
            env: { USER: "guide-user", REVIEW_SETTING: value },
          });
        yield* landofile(
          app(
            "environment-review",
            "    environment:\n      FIRST: '{{ env.REVIEW_SETTING | default(\"default\") }}'\n      SECOND: '{{ env.REVIEW_SETTING | default(\"default\") }}'\n      USERNAME: '{{ env.USER }}'\n",
          ),
        );
        const unset = yield* run("start --dry-run");
        expect(unset.exitCode, unset.stdout).toBe(0);
        const lint = yield* run("app:config:lint", "sample-first-value");
        expect(JSON.parse(lint.stdout).result.violations).toMatchObject([
          { reason: "environment", path: ["services", "web", "environment", "FIRST"] },
        ]);
        const refused = yield* run("start --dry-run", "sample-first-value");
        expect(refused.exitCode).toBe(1);
        expect(JSON.parse(refused.stdout.trim().split("\n").at(-1) ?? "").envelope.error).toMatchObject({
          _tag: "HostApprovalRequiredError",
          items: [{ kind: "environment", path: ["services", "web", "environment", "FIRST"] }],
        });
        expect(`${lint.stdout}${lint.stderr}${refused.stdout}${refused.stderr}`).not.toContain(
          "sample-first-value",
        );
        expect((yield* run("app:trust", "sample-first-value")).exitCode).toBe(0);
        expect((yield* run("start", "sample-replacement-value")).exitCode).toBe(0);
      }),
  },
  {
    id: "environment-approval-for-container-tooling",
    reason:
      "A container task checks the same environment access as start; a host task uses its own approval.",
    tags: ["approval", "environment", "tooling"],
    layer: "scenario",
    timeout: 60000,
    run: (context) =>
      Effect.gen(function* () {
        const { cwd, landofile } = project(context);
        const run = (command: string) =>
          context.runCli(`lando ${command} --format=json`, {
            cwd,
            env: { REVIEW_CONTAINER: "sample-container", REVIEW_HOST_ONLY: "sample-host" },
          });
        yield* landofile(
          `${app("review-tooling", "")}tooling:
  container-review:
    service: web
    cmd: 'echo {{ env.REVIEW_CONTAINER }}'
  host-review:
    service: ':host'
    cmd: 'echo {{ env.REVIEW_HOST_ONLY }}'
`,
        );
        const unapproved = yield* run("container-review");
        expect(unapproved.exitCode).toBe(1);
        expect(JSON.parse(unapproved.stdout).error, unapproved.stdout).toMatchObject({
          _tag: "HostApprovalRequiredError",
          items: [{ kind: "environment", path: ["tooling", "container-review", "cmd"] }],
        });
        const lint = yield* run("app:config:lint");
        expect(
          JSON.parse(lint.stdout).result.violations.filter(
            ({ reason }: { reason: string }) => reason === "environment",
          ),
        ).toMatchObject([{ path: ["tooling", "container-review", "cmd"] }]);
      }),
  },
  {
    id: "environment-approval-for-secrets-and-proxy",
    reason: "Only granted environment secrets and inherited proxy URLs with credentials need approval.",
    tags: ["approval", "environment"],
    layer: "scenario",
    timeout: 60000,
    run: (context) =>
      Effect.gen(function* () {
        const { cwd, landofile } = project(context);
        yield* landofile(
          `${app("review-environment", "    secrets: [granted]\n    outboundProxy: { inherit: true }\n")}secrets:
  granted: { environment: REVIEW_GRANTED }
  unused: { environment: REVIEW_UNUSED }
`,
        );
        const run = (command: string) =>
          context.runCli(`lando ${command} --format=json`, {
            cwd,
            env: {
              REVIEW_GRANTED: "sample-granted",
              REVIEW_UNUSED: "sample-unused",
              HTTP_PROXY: "http://example-user:example-password@proxy.example.test:8080",
              HTTPS_PROXY: "http://proxy.example.test:8080",
              ALL_PROXY: undefined,
            },
          });
        const refused = yield* run("start --dry-run");
        expect(refused.exitCode).toBe(1);
        const { error } = JSON.parse(refused.stdout.trim().split("\n").at(-1) ?? "").envelope;
        expect(error).toMatchObject({
          _tag: "HostApprovalRequiredError",
          items: [
            { kind: "environment", path: ["secrets", "granted", "environment"] },
            { kind: "environment", path: ["services", "web", "outboundProxy", "inherit"] },
          ],
        });
        expect(`${refused.stdout}${refused.stderr}`).not.toContain("example-password");
      }),
  },
  {
    id: "environment-approval-wherever-a-project-reads-one",
    reason:
      "One review names each variable a project reads, wherever it reads it, and leaves out in-project values and host code.",
    tags: ["approval", "environment"],
    layer: "scenario",
    timeout: 60000,
    run: (context) =>
      Effect.gen(function* () {
        const { cwd } = project(context);
        const names = "TEMPLATE INCLUDE VARIANT REMOTE EVENT HOST_STEP TYPESCRIPT".split(" ");
        const env = Object.fromEntries(names.map((name) => [`REVIEW_${name}`, "sample"]));
        const run = (command: string, more = {}) =>
          context.runCli(`lando ${command} --format=json`, { cwd, env: { ...env, ...more } });
        const environment = Effect.map(run("app:config:lint"), ({ stdout }) =>
          JSON.parse(stdout)
            .result.violations.filter(({ reason }: { reason?: string }) => reason === "environment")
            .map(
              ({ path, source, detail }: { path: string[]; source?: { path: string[] }; detail: string[] }) =>
                `${(source?.path ?? path).join(".")}: ${detail[0]}`,
            )
            .sort(),
        );
        const read = (name: string) => `Read REVIEW_${name} from your environment`;
        yield* write(context, "project/shared.yml", "x-shared: true\n");
        yield* write(context, "project/.env", "REVIEW_IN_PROJECT=1\n");
        yield* write(
          context,
          "project/.lando.local.yml",
          "template: lando\nx-rendered: '{{ env.REVIEW_TEMPLATE }}'\n",
        );
        yield* write(
          context,
          "project/.lando.yml",
          `${app("review-places", "    env_file: [.env]\n    environment:\n      GONE: '{{ env.REVIEW_IN_PROJECT | default(\"none\") }}'\n")}includes:
  - source: ./shared.yml
    when: '{{ env.REVIEW_INCLUDE == "sample" }}'
variants:
  - when: '{{ env.REVIEW_VARIANT == "sample" }}'
    config: { x-variant: true }
remotes:
  elsewhere: { source: test, endpoint: '{{ env.REVIEW_REMOTE }}' }
events:
  post-start:
    - cmd: 'echo {{ env.REVIEW_EVENT }}'
      service: web
    - cmd: 'echo {{ env.REVIEW_HOST_STEP }}'
      service: ':host'
`,
        );
        expect(yield* environment).toEqual([
          `events.post-start.0.cmd: ${read("EVENT")}`,
          `includes.0.when: ${read("INCLUDE")}`,
          `remotes.elsewhere.endpoint: ${read("REMOTE")}`,
          `template: ${read("TEMPLATE")}`,
          `variants.0.when: ${read("VARIANT")}`,
        ]);
        for (const command of ["start", "restart", "rebuild --yes"]) {
          const refused = yield* run(command);
          expect(refused.exitCode, `${command}: ${refused.stdout}`).toBe(1);
          expect(
            refused.stdout.match(/"kind":"environment"/gu)?.length,
            refused.stdout,
          ).toBeGreaterThanOrEqual(5);
        }

        yield* Effect.promise(() => Bun.file(join(cwd, ".lando.local.yml")).delete());
        yield* write(
          context,
          "project/.lando.local.ts",
          "export default { 'x-local': process.env.REVIEW_TYPESCRIPT ?? 'none' };\n",
        );
        yield* write(
          context,
          "project/.lando.yml",
          app(
            "review-places",
            "    environment:\n      NAMED: '{{ env.REVIEW_EVENT }}'\n      ANY: '{{ env[app.name] | default(\"none\") }}'\n",
          ),
        );
        expect((yield* run("app:trust")).exitCode).toBe(0);
        expect(yield* environment).toEqual([
          "services.web.environment.ANY: Read any variable from your environment",
        ]);
        expect((yield* run("start")).exitCode).toBe(0);
      }),
  },
  {
    id: "environment-approval-before-an-include-is-fetched",
    reason: "A Git include whose address, version, or condition reads a variable waits for approval.",
    tags: ["approval", "environment", "includes"],
    layer: "scenario",
    timeout: 60000,
    run: (context) =>
      Effect.gen(function* () {
        const { cwd, landofile } = project(context);
        const requests: string[] = [];
        const server = yield* Effect.acquireRelease(
          Effect.sync(() =>
            Bun.serve({
              hostname: "127.0.0.1",
              port: 0,
              fetch: ({ url }) => {
                requests.push(new URL(url).pathname);
                return new Response("No repository here.", { status: 404 });
              },
            }),
          ),
          (running) => Effect.promise(() => running.stop(true)),
        );
        const run = (command: string, value: string) =>
          context.runCli(`lando ${command} --format=json`, { cwd, env: { REVIEW_TEAM: value } });
        const includes = (source: string, extra = "") =>
          landofile(
            `${app("review-include", "")}includes:\n  - source: '${source}'\n    path: fragment.yml\n${extra}`,
          );
        const team = "{{ env.REVIEW_TEAM }}";
        const address = `http://127.0.0.1:${server.port}`;
        for (const [field, source, extra] of [
          ["source", `${address}/${team}/shared.git`, ""],
          ["version", `${address}/shared.git`, `    version: '${team}'\n`],
          ["when", `${address}/shared.git`, `    when: '{{ env.REVIEW_TEAM == "platform" }}'\n`],
        ] as const) {
          yield* includes(source, extra);
          // An update fetches every include without reading its condition.
          const commands = ["start", "app:config", ...(field === "when" ? [] : ["app:includes:update"])];
          for (const command of commands) {
            const refused = yield* run(command, "platform");
            expect(refused.exitCode, `${command}: ${refused.stdout}`).toBe(1);
            expect(refused.stdout).toContain("HostApprovalRequiredError");
            expect(refused.stdout).toContain(`"includes",0,"${field}"`);
            expect(requests).toEqual([]);
          }
        }

        yield* includes(`${address}/${team}/shared.git`);
        yield* run("start --trust-project", "platform");
        expect(requests[0]).toStartWith("/platform/shared.git/");

        // One approval covers the fetch and the start, and a new value needs no other.
        const repository = (name: string) =>
          Effect.gen(function* () {
            const folder = join(context.testDir, "repositories", name);
            yield* write(context, `repositories/${name}/fragment.yml`, "x-shared: true\n");
            for (const args of [
              ["init", "--quiet"],
              ["add", "."],
              ["-c", "user.name=Guide", "-c", "user.email=guide@example.test", "commit", "-qm", "shared"],
            ])
              expect(Bun.spawnSync(["git", ...args], { cwd: folder }).exitCode).toBe(0);
          });
        yield* repository("one");
        yield* repository("two");
        yield* includes(`${Bun.pathToFileURL(join(context.testDir, "repositories")).href}/${team}`);
        const trusted = yield* run("app:trust", "one");
        expect(trusted.exitCode, trusted.stdout).toBe(0);
        for (const value of ["one", "two"]) {
          const next = yield* run("start", value);
          expect(next.exitCode, next.stdout).toBe(0);
        }
      }),
  },
  {
    id: "secret-approval-follows-the-reference",
    reason:
      "One question names every secret reference the project uses, without looking for the value, and a new value needs no other.",
    tags: ["approval", "secrets"],
    layer: "scenario",
    timeout: 60000,
    run: (context) =>
      Effect.gen(function* () {
        const { cwd, landofile } = project(context);
        const bin = join(context.testDir, "bin");
        const contacted = join(bin, "op-was-run");
        yield* write(context, "bin/op", `#!/bin/sh\ntouch '${contacted}'\necho value\n`);
        yield* Effect.promise(() => chmod(join(bin, "op"), 0o755));
        const run = (command: string, value?: string) =>
          context.runCli(`lando ${command} --format=json`, {
            cwd,
            env: {
              PATH: `${bin}:${process.env.PATH}`,
              LANDO_SECRET_DB_PASSWORD: value,
              LANDO_SECRET_API_KEY: value,
              LANDO_SECRET_TASK: value,
              LANDO_SECRET_REMOTE: value,
            },
          });
        const uses = (rest = "") =>
          landofile(
            `${app("review-secrets", `    secrets: [granted, '\${secret:API_KEY}']\n    environment:\n      DB_PASSWORD: '\${secret:DB_PASSWORD}'\n      AGAIN: 'x-\${secret:DB_PASSWORD}'\n${rest}`)}secrets:
  granted: { content: '{{ app.name }}-\${secret:op://Work/Deploy/token}' }
  unused: { content: '\${secret:UNUSED}' }
tooling:
  inside: { service: web, cmd: 'echo \${secret:TASK}' }
  outside: { service: ':host', cmd: 'echo \${secret:HOST_TASK}' }
`,
          );
        const wanted = [
          "Read op://Work/Deploy/token from your secret store",
          "Read the secret API_KEY",
          "Read the secret DB_PASSWORD",
          "Read the secret TASK",
        ];
        const listed = (items: readonly { kind?: string; reason?: string; detail?: string[] }[]) =>
          items
            .filter(({ kind, reason }) => (kind ?? reason) === "secret-reference")
            .map(({ detail }) => detail?.[0])
            .sort();
        yield* uses();
        const lint = yield* run("app:config:lint");
        expect(listed(JSON.parse(lint.stdout).result.violations), lint.stdout).toEqual(wanted);
        for (const command of ["start --dry-run", "inside"]) {
          const refused = yield* run(command, "sample-first-value");
          expect(refused.exitCode, refused.stdout).toBe(1);
          const last = JSON.parse(refused.stdout.trim().split("\n").at(-1) ?? "");
          const { error } = last.envelope ?? last;
          expect(error).toMatchObject({ _tag: "HostApprovalRequiredError" });
          expect(listed(error.items), command).toEqual(wanted);
          expect(`${refused.stdout}${refused.stderr}`).not.toContain("sample-first-value");
        }
        const trusted = yield* run("app:trust", "sample-first-value");
        expect(trusted.exitCode, trusted.stdout).toBe(0);
        expect(yield* Effect.promise(() => Bun.file(contacted).exists())).toBe(false);
        for (const value of ["sample-first-value", "sample-replacement-value"]) {
          const next = yield* run("start --dry-run", value);
          expect(next.exitCode, next.stdout).toBe(0);
        }
        yield* uses("      NEW: '${secret:API_KEY_2}'\n");
        const changed = yield* run("start --dry-run", "sample-first-value");
        expect(changed.exitCode).toBe(1);
        expect(
          listed(JSON.parse(changed.stdout.trim().split("\n").at(-1) ?? "").envelope.error.items),
        ).toEqual(["Read the secret API_KEY_2"]);
      }),
  },
  {
    id: "hardening-needs-no-approval",
    reason:
      "Settings that only take powers away from a service must need no approval, alone or beside cap_add.",
    tags: ["approval", "compose"],
    layer: "scenario",
    timeout: 60000,
    run: (context) =>
      Effect.gen(function* () {
        const { landofile, lint, start, trust } = project(context);
        yield* landofile(
          app(
            "hardened",
            "    cap_drop: [ALL]\n    cap_add: [CHOWN, SETUID, SETGID]\n    read_only: true\n    security_opt: ['no-new-privileges:true']\n    sysctls: { net.ipv4.ip_unprivileged_port_start: 0 }\n    group_add: ['1001']\n",
          ),
        );
        expect(yield* lint).toEqual({ valid: true, findings: [] });
        expect(yield* start()).toEqual(started);

        // With `cap_add`, dropping less gives the service more, so the question shows both.
        yield* landofile(app("hardened", "    cap_add: [ALL]\n    cap_drop: [SYS_ADMIN]\n"));
        expect(yield* lint).toEqual({
          valid: true,
          findings: ["landofile.host-access container-security services.web.cap_add"],
        });
        expect((yield* trust).result.items).toMatchObject([
          {
            kind: "container-security",
            path: ["services", "web", "cap_add"],
            detail: expect.arrayContaining([
              expect.stringContaining('cap_add: ["ALL"]'),
              expect.stringContaining('cap_drop: ["SYS_ADMIN"]'),
            ]),
          },
        ]);
        expect(yield* start()).toEqual(started);
        for (const less of [
          "    cap_add: [ALL]\n    cap_drop: [SYS_ADMIN, SYS_PTRACE]\n",
          "    cap_add: [NET_ADMIN]\n",
        ]) {
          yield* landofile(app("hardened", less));
          expect(yield* start()).toEqual(started);
        }
        yield* landofile(app("hardened", "    cap_add: [ALL]\n"));
        expect(yield* start()).toEqual(asks("services.web.cap_add changed"));
      }),
  },
  {
    id: "asking-for-less-needs-no-approval",
    reason:
      "Giving up a power or the right to change a mount must not ask again, and the question must mark what changed.",
    tags: ["approval", "compose"],
    layer: "scenario",
    timeout: 60000,
    run: (context) =>
      Effect.gen(function* () {
        const { landofile, start, trust } = project(context);
        const web = (powers: string, mount: string) =>
          landofile(app("reduced", `    cap_add: [${powers}]\n    mounts: ["../shared:/shared${mount}"]\n`));
        yield* write(context, "shared/notes.txt", "notes\n");
        yield* web("NET_ADMIN, SYS_PTRACE", "");
        yield* trust;
        expect(yield* start()).toEqual(started);
        yield* web("SYS_PTRACE", ":ro");
        expect(yield* start()).toEqual(started);
        yield* web("SYS_PTRACE, SYS_ADMIN", ":ro");
        expect(yield* start()).toEqual(asks("services.web.cap_add changed"));
      }),
  },
  {
    id: "seccomp-profile-is-part-of-the-approval",
    reason: "An edit of an approved seccomp profile must ask again, and a new layout of it must not.",
    tags: ["approval", "compose"],
    layer: "scenario",
    timeout: 60000,
    run: (context) =>
      Effect.gen(function* () {
        const { landofile, lint, start, trust } = project(context);
        yield* landofile(
          app("seccomp", "    security_opt: ['no-new-privileges:true', 'seccomp:./profile.json']\n"),
        );
        yield* write(context, "project/profile.json", PROFILE);
        expect(yield* lint).toEqual({
          valid: true,
          findings: ["landofile.host-access container-security services.web.security_opt"],
        });
        expect((yield* trust).result).toMatchObject({
          action: "approved",
          items: [
            {
              kind: "container-security",
              path: ["services", "web", "security_opt"],
              detail: expect.arrayContaining(["  Lando asks again when ./profile.json changes."]),
            },
          ],
        });

        expect(yield* start()).toEqual(started);

        yield* write(context, "project/profile.json", JSON.stringify(JSON.parse(PROFILE), null, 2));
        expect(yield* start()).toEqual(started);
        yield* write(context, "project/profile.json", PROFILE.replace('["read"]', '["read","write"]'));
        expect(yield* start()).toEqual(asks("services.web.security_opt changed"));

        // The engine uses the last profile, so swapping two that were approved gives the service another one.
        const both = (options: string) => landofile(app("seccomp", `    security_opt: [${options}]\n`));
        yield* both("'seccomp:unconfined', 'seccomp:./profile.json'");
        yield* trust;
        expect(yield* start()).toEqual(started);
        yield* both("'seccomp:./profile.json', 'seccomp:unconfined'");
        expect(yield* start()).toEqual(asks("services.web.security_opt changed"));
        yield* landofile(
          app("seccomp", "    security_opt: ['no-new-privileges:true', 'seccomp:./profile.json']\n"),
        );

        yield* write(context, "project/profile.json", "[]");
        const { valid, findings } = yield* lint;
        expect(valid).toBe(false);
        expect(findings).toContain("landofile.service - services.web.security_opt.1");
      }),
  },
  {
    id: "seccomp-profile-applies",
    reason: "The engine must apply the profile a project names, and apply an approved edit of it.",
    tags: ["@smoke", "approval", "compose"],
    layer: "e2e",
    platforms: ["linux"],
    timeout: 300_000,
    run: (context) =>
      Effect.gen(function* () {
        const { cwd, landofile, start } = project(context);
        const makePipe = Effect.map(
          context.runCli(["exec", "web", "--", "mkfifo", "/tmp/pipe"], { cwd }),
          ({ exitCode }) => exitCode === 0,
        );
        yield* landofile(
          app(
            "seccomp-applies",
            "    command: [sleep, infinity]\n    init: true\n    security_opt: ['seccomp:./profile.json']\n",
          ),
        );
        yield* write(
          context,
          "project/profile.json",
          '{"defaultAction":"SCMP_ACT_ALLOW","syscalls":[{"names":["mknod","mknodat"],"action":"SCMP_ACT_ERRNO"}]}',
        );
        yield* Effect.addFinalizer(() =>
          context.runCli("lando destroy --yes --volumes", { cwd }).pipe(Effect.ignore),
        );
        expect(yield* start(" --trust-project")).toEqual(started);
        expect(yield* makePipe).toBe(false);

        yield* write(context, "project/profile.json", '{"defaultAction":"SCMP_ACT_ALLOW"}');
        expect(yield* start()).toEqual(asks("services.web.security_opt changed"));
        expect(yield* start(" --trust-project")).toEqual(started);
        expect(yield* makePipe).toBe(true);
      }),
  },
  {
    id: "unreadable-profile-approves-nothing",
    reason: "app:trust must not approve a setting it can't read, and must say how to find the error.",
    tags: ["approval", "compose"],
    layer: "scenario",
    timeout: 60000,
    run: (context) =>
      Effect.gen(function* () {
        const { landofile, lint, trust } = project(context);
        yield* landofile(app("no-profile", "    security_opt: ['seccomp:./missing.json']\n"));
        const { valid, findings } = yield* lint;
        expect(valid).toBe(false);
        expect(findings).toContain("landofile.service - services.web.security_opt.0");

        const refused = yield* trust;
        expect(refused.exitCode).toBe(1);
        expect(refused.error).toMatchObject({
          _tag: "HostApprovalRequiredError",
          message: expect.stringContaining("./missing.json"),
          remediation: expect.stringContaining("lando app:config:lint"),
        });
      }),
  },
  {
    id: "output-sent-elsewhere-asks",
    reason:
      "Logging that keeps output on this computer needs no approval, a driver that sends it away asks, and a path is refused.",
    tags: ["approval", "compose"],
    layer: "scenario",
    timeout: 60000,
    run: (context) =>
      Effect.gen(function* () {
        const { landofile, lint, start } = project(context);
        const logging = (value: string) => app("log-output", `    logging: ${value}\n`);
        const leaves = {
          valid: true,
          findings: ["landofile.host-access container-security services.web.logging"],
        };

        yield* landofile(logging("{ driver: json-file, options: { max-size: 10m, max-file: '3' } }"));
        expect(yield* lint).toEqual({ valid: true, findings: [] });
        expect(yield* start()).toEqual(started);

        yield* landofile(logging("{ driver: syslog, options: { syslog-address: 'udp://192.0.2.1' } }"));
        expect(yield* lint).toEqual(leaves);
        expect(yield* start()).toEqual(asks("services.web.logging"));

        yield* landofile(logging("{ driver: json-file, options: { fluentd-address: '192.0.2.1' } }"));
        expect(yield* lint).toEqual(leaves);

        yield* landofile(logging("{ driver: json-file, options: { path: /tmp/web.log } }"));
        expect(yield* lint).toEqual({
          valid: false,
          findings: ["landofile.validation logging.path services.web.logging.options.path"],
        });
        expect((yield* start()).exitCode).toBe(1);
      }),
  },
  {
    id: "compose-settings-under-providers-are-refused",
    reason: "Compose settings under providers.compose would skip the review, so lint refuses them.",
    tags: ["approval", "compose"],
    layer: "scenario",
    timeout: 60000,
    run: (context) =>
      Effect.gen(function* () {
        const { landofile, lint, start } = project(context);
        yield* landofile(
          app("under-providers", "    providers:\n      compose:\n        privileged: true\n"),
        );
        expect(yield* lint).toEqual({
          valid: false,
          findings: ["landofile.service - services.web.providers.compose"],
        });
        expect((yield* start()).exitCode).toBe(1);
      }),
  },
  {
    id: "env-file-approval-covers-the-place",
    reason:
      "An approved env file outside the project may change its values without a question, for one service or all.",
    tags: ["approval", "env"],
    layer: "scenario",
    timeout: 60000,
    run: (context) =>
      Effect.gen(function* () {
        const { landofile, lint, start, trust } = project(context);
        yield* write(context, "shared/all.env", "TEAM=platform\n");
        yield* write(context, "shared/web.env", "API_URL=https://one.example.test\n");
        yield* write(context, "project/local.env", "LOCAL=1\n");
        yield* landofile(
          `serviceDefaults:\n  env_file: ../shared/all.env\n${app("env-files", "    env_file: [./local.env, ../shared/web.env]\n")}`,
        );
        expect(yield* lint).toEqual({
          valid: true,
          findings: [
            "landofile.host-access env-file serviceDefaults.env_file.0",
            "landofile.host-access env-file services.web.env_file.1",
          ],
        });
        expect((yield* start()).error).toBe("HostApprovalRequiredError");

        const approved = yield* trust;
        expect(approved.result.items.map(({ detail }: { detail: readonly string[] }) => detail[0])).toEqual([
          expect.stringMatching(/^Let every service of the app read .*all\.env/u),
          expect.stringMatching(/^Let service web read .*web\.env/u),
        ]);
        expect(yield* start()).toEqual(started);

        yield* write(context, "shared/web.env", "API_URL=https://two.example.test\n");
        expect(yield* start()).toEqual(started);
      }),
  },
  {
    id: "trust-project-after-a-task-name",
    reason: "--trust-project must approve a host task when it follows the task's name.",
    tags: ["approval", "tooling"],
    layer: "scenario",
    timeout: 60000,
    run: (context) =>
      Effect.gen(function* () {
        const { cwd, landofile } = project(context);
        yield* landofile(
          `${app("task-flag", "")}tooling:\n  probe:\n    service: ":host"\n    cmd: echo probed\n`,
        );
        const refused = yield* context.runCli("lando probe --format=json", { cwd });
        expect(refused.exitCode, refused.stdout).toBe(1);
        expect(refused.stdout).toContain("HostApprovalRequiredError");

        const once = yield* context.runCli("lando probe --trust-project", { cwd });
        expect(once.exitCode, once.stderr).toBe(0);
        expect(once.stdout).toContain("probed");

        // The flag saves what it approved, like a yes to the question.
        const next = yield* context.runCli("lando probe", { cwd });
        expect(next.exitCode, next.stderr).toBe(0);
      }),
  },
];
