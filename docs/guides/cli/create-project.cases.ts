import { expect } from "bun:test";
import { chmod, mkdir, readFile, readdir, realpath, rm, stat, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { ScenarioCliProcess, ScenarioContext } from "@lando/core/testing";
import { layer as eventLayer } from "@lando/engine/services/event-service";
import { withTemplateRunJournal } from "@lando/engine/template-run/journal";
import { makeLandoPaths } from "@lando/paths";
import { canonicalJson, sha256Hex } from "@lando/sdk/digest";
import { TemplateEvent } from "@lando/sdk/events";
import { appIdentityKey } from "@lando/sdk/schema";
import { PathsService } from "@lando/sdk/services";
import { makeMintingCertificateAuthority } from "@lando/sdk/test";
import { layerAt } from "@lando/state-store";
import { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { Effect, Layer, Redacted, Schema } from "effect";
import type { GuideCase } from "../../../scripts/guides/guide-case.ts";

const gitTemplateSource = "# {{ answers.title }}\n";

async function createGitTemplate(root: string): Promise<string> {
  const repo = join(root, "starter");
  await mkdir(join(repo, "files"), { recursive: true });
  await writeFile(
    join(repo, "template.yml"),
    `id: starter
title: Starter
description: Create a readme
version: 1.0.0
questions:
  - name: title
    type: text
    message: Page title
`,
  );
  await writeFile(join(repo, "files", "README.md.tmpl"), gitTemplateSource);
  const env = {
    PATH: process.env.PATH,
    HOME: root,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: join(root, "gitconfig"),
    GIT_TERMINAL_PROMPT: "0",
    GIT_AUTHOR_NAME: "Fixture",
    GIT_AUTHOR_EMAIL: "fixture@example.test",
    GIT_COMMITTER_NAME: "Fixture",
    GIT_COMMITTER_EMAIL: "fixture@example.test",
  };
  for (const args of [
    ["init", "-q", "-b", "main", "--template="],
    ["add", "."],
    ["commit", "-qm", "Starter"],
  ]) {
    const git = Bun.spawnSync(["git", ...args], { cwd: repo, env, timeout: 5_000 });
    expect(git.exitCode, git.stderr.toString()).toBe(0);
  }
  return Bun.pathToFileURL(repo).href;
}

const expectMissing = (...paths: readonly string[]) =>
  Effect.promise(async () => {
    for (const path of paths) await expect(stat(path)).rejects.toMatchObject({ code: "ENOENT" });
  });

const lando = resolve(import.meta.dirname, "../../../core/bin/lando.ts");
const requiredPlugin = "@fixture/template-required";
const secondPlugin = "@fixture/template-second";
const pluginVersion = "1.2.3";
const trustQuestion = "Install this plugin now?";
const installedPluginMessage = `Installed plugin ${requiredPlugin}@${pluginVersion}, which this template requires.`;
const templateMessage = "Starter files are ready.";

type RegistryPlugin = {
  readonly name: string;
  readonly entry?: string;
  readonly postinstall?: string;
};

/** Serve HTTPS from a CA the returned environment trusts, with every Lando root inside `testDir`. */
const serveTrusted = Effect.fnUntraced(function* (
  testDir: string,
  fetch: (request: Request) => Response | Promise<Response>,
) {
  const leaf = yield* makeMintingCertificateAuthority().issueCert({ cn: "127.0.0.1", sans: ["127.0.0.1"] });
  const caPath = join(testDir, "server-ca.pem");
  yield* Effect.promise(() => writeFile(caPath, leaf.root.certificate));
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    tls: { cert: leaf.certificate, key: Redacted.value(leaf.privateKey) },
    fetch,
  });
  yield* Effect.addFinalizer(() => Effect.sync(() => server.stop(true)));
  const env = {
    PATH: process.env.PATH,
    TERM: "xterm",
    LANDO_NO_OPENTUI_PROMPTS: "1",
    LANDO_USER_CONF_ROOT: join(testDir, "conf"),
    LANDO_USER_DATA_ROOT: join(testDir, "data"),
    LANDO_USER_CACHE_ROOT: join(testDir, "cache"),
    LANDO_SYSTEM_PLUGIN_ROOT: join(testDir, "system-plugins"),
    LANDO_NETWORK_CA_CERTS: JSON.stringify([caPath]),
  };
  return { origin: server.url.origin, env };
});

const reviewedHugoTitle = "Reviewed Hugo site with a deliberately long title for narrow terminal displays";

/** Make the global config's index a server whose only entry is a reviewed template named `hugo`. */
const serveReviewedHugo = Effect.fnUntraced(function* (testDir: string) {
  const requests: string[] = [];
  const { origin, env } = yield* serveTrusted(testDir, (request) => {
    const { pathname, origin } = new URL(request.url);
    requests.push(pathname);
    if (pathname !== "/index.json") return new Response(null, { status: 404 });
    return Response.json({
      schemaVersion: 1,
      entries: [
        {
          name: "hugo",
          kind: "template",
          summary: reviewedHugoTitle,
          locator: { kind: "git", url: `${origin}/reviewed.git`, commit: "a".repeat(40) },
          runnableDigest: "b".repeat(64),
        },
      ],
    });
  });
  yield* Effect.promise(async () => {
    await mkdir(env.LANDO_USER_CONF_ROOT, { recursive: true });
    await writeFile(
      join(env.LANDO_USER_CONF_ROOT, "config.yml"),
      `sources:\n  indexUrl: ${origin}/index.json\n`,
    );
  });
  return { env, requests };
});

const requiredPluginFixture = Effect.fnUntraced(function* (
  { testDir }: ScenarioContext,
  plugins: readonly RegistryPlugin[] = [{ name: requiredPlugin }],
) {
  const starter = join(testDir, "starter");
  yield* Effect.promise(async () => {
    await mkdir(join(starter, "files"), { recursive: true });
    await Promise.all([
      writeFile(
        join(starter, "template.yml"),
        `id: starter
title: Starter
description: Create a project with required plugins.
version: 1.0.0
requires:
  plugins: ${JSON.stringify(plugins.map(({ name }) => name))}
steps:
  - files: {}
  - message: ${templateMessage}
`,
      ),
      writeFile(join(starter, "files", "README"), "created\n"),
    ]);
  });
  const packages = new Map<string, { readonly archive: Blob; readonly integrity: string }>(
    yield* Effect.promise(() =>
      Promise.all(
        plugins.map(async ({ name, entry = "index.js", postinstall }) => {
          const archive = await new Bun.Archive(
            {
              "package/package.json": JSON.stringify({
                name,
                version: pluginVersion,
                landoPlugin: { name, version: pluginVersion, api: 4, entry },
                ...(postinstall === undefined ? {} : { scripts: { postinstall } }),
              }),
              "package/index.js": "export {};\n",
            },
            { compress: "gzip" },
          ).blob();
          const integrity = `sha512-${new Bun.CryptoHasher("sha512").update(await archive.arrayBuffer()).digest("base64")}`;
          return [`/${name}`, { archive, integrity }] as const;
        }),
      ),
    ),
  );
  const requests: string[] = [];
  const { origin, env } = yield* serveTrusted(testDir, (request) => {
    const url = new URL(request.url);
    const path = decodeURIComponent(url.pathname);
    requests.push(path);
    const archive = path.endsWith(".tgz");
    const pkg = packages.get(archive ? path.slice(0, -4) : path);
    if (pkg === undefined) return new Response(null, { status: 404 });
    if (archive) return new Response(pkg.archive);
    return Response.json({
      "dist-tags": { latest: pluginVersion },
      versions: {
        [pluginVersion]: { dist: { tarball: `${url.origin}${path}.tgz`, integrity: pkg.integrity } },
      },
    });
  });
  const pluginsRoot = join(env.LANDO_USER_DATA_ROOT, "plugins");
  return {
    cwd: testDir,
    env: {
      ...env,
      NPM_CONFIG_REGISTRY: `${origin}/`,
      NPM_CONFIG_USERCONFIG: join(testDir, "absent.npmrc"),
    },
    requests,
    pluginsRoot,
    registry: join(pluginsRoot, "registry.json"),
    destination: join(testDir, "destination"),
  };
});

const templateArgs = ["./starter", "destination"] as const;

/** Report a hung command's output before the case's 60 s limit. A slow Intel Mac runner needs over 20 s for one. */
const COMMAND_HANG_MS = 45_000;

const createInTerminal = (
  {
    cwd,
    env,
    columns = 160,
  }: {
    readonly cwd: string;
    readonly env: Readonly<Record<string, string | undefined>>;
    readonly columns?: number;
  },
  answers: readonly string[],
  args: readonly string[] = ["create", ...templateArgs],
  question = trustQuestion,
) =>
  Effect.promise(async () => {
    let output = "";
    let prompts = 0;
    const decoder = new TextDecoder();
    const drained = Promise.withResolvers<void>();
    const child = Bun.spawn({
      cmd: [process.execPath, "--no-env-file", lando, "--renderer=plain", ...args],
      cwd,
      env,
      terminal: {
        cols: columns,
        rows: 30,
        data: (terminal, chunk) => {
          output += decoder.decode(chunk, { stream: true });
          const count = Bun.stripANSI(output).split(question).length - 1;
          while (prompts < count) {
            terminal.write(answers[prompts] ?? "\r");
            prompts++;
          }
        },
        exit: () => drained.resolve(),
      },
    });
    const timedOut = Promise.withResolvers<"timeout">();
    const deadline = setTimeout(() => timedOut.resolve("timeout"), COMMAND_HANG_MS);
    try {
      const exit = await Promise.race([
        Promise.all([child.exited, drained.promise]).then(([code]) => code),
        timedOut.promise,
      ]);
      const text = Bun.stripANSI(output + decoder.decode());
      if (exit === "timeout") throw new Error(`Template CLI timed out (${args.join(" ")}):\n${text}`);
      return { exit, prompts, text };
    } finally {
      clearTimeout(deadline);
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      try {
        await child.exited;
      } finally {
        child.terminal?.close();
      }
    }
  });

const createGitConsentInTerminal = (input: {
  readonly cwd: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly locator: string;
  readonly destination: string;
  readonly choice: "1" | "2" | "3";
}) =>
  Effect.promise(async () => {
    let output = "";
    let answered = false;
    const decoder = new TextDecoder();
    const drained = Promise.withResolvers<void>();
    const child = Bun.spawn({
      cmd: [
        process.execPath,
        "--no-env-file",
        lando,
        "--renderer=plain",
        "create",
        input.locator,
        input.destination,
        "--answer",
        "title=Welcome",
      ],
      cwd: input.cwd,
      env: input.env,
      terminal: {
        cols: 40,
        rows: 30,
        data: (terminal, chunk) => {
          output += decoder.decode(chunk, { stream: true });
          if (!answered && Bun.stripANSI(output).includes("Approve and trust this revision")) {
            answered = true;
            terminal.write(`${input.choice}\r`);
          }
        },
        exit: () => drained.resolve(),
      },
    });
    const timedOut = Promise.withResolvers<"timeout">();
    const deadline = setTimeout(() => timedOut.resolve("timeout"), COMMAND_HANG_MS);
    try {
      const exit = await Promise.race([
        Promise.all([child.exited, drained.promise]).then(([code]) => code),
        timedOut.promise,
      ]);
      const text = Bun.stripANSI(output + decoder.decode());
      if (exit === "timeout") throw new Error(`Template consent timed out:\n${text}`);
      return { exit, text };
    } finally {
      clearTimeout(deadline);
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      try {
        await child.exited;
      } finally {
        child.terminal?.close();
      }
    }
  });

const starterManifest = `id: starter
title: Site starter
description: Prepare a site and a Drupal module.
version: 1.0.0
questions:
  - name: project
    type: text
    message: Site title
steps:
  - id: module
    template: drupal-module
  - message: 'Site {{ answers.project }}'
`;

const mappedExpression = '{{ replace(lower(answers.project), " ", "_") }}';
const mappedManifest = starterManifest.replace(
  "    template: drupal-module\n",
  `    template: drupal-module\n    answers:\n      project: '${mappedExpression}'\n`,
);

const prepareStarter = Effect.fnUntraced(function* (
  context: ScenarioContext,
  manifest: string,
  answers: Record<string, string>,
) {
  const root = yield* Effect.promise(() => realpath(context.testDir));
  const starter = join(root, "starter");
  const setManifest = (text: string) => Effect.promise(() => writeFile(join(starter, "template.yml"), text));
  yield* Effect.promise(async () => {
    await mkdir(join(starter, "files"), { recursive: true });
    await writeFile(join(starter, "files", "README.md.tmpl"), "# {{ answers.project }}\n");
    await writeFile(join(root, "answers.json"), JSON.stringify(answers));
  });
  yield* setManifest(manifest);
  const invoke = (exit: number, command: string, ...args: string[]) =>
    context
      .runCli(["lando", command, "./starter", ...args, "--format=json"], {
        env: { LANDO_PROVIDER: "disabled" },
      })
      .pipe(
        Effect.map(({ exitCode, stdout }) => {
          expect(exitCode, stdout).toBe(exit);
          return JSON.parse(stdout);
        }),
      );
  return { root, setManifest, invoke };
});

export const cases: readonly GuideCase[] = [
  {
    tags: ["cli", "template", "plugins"],
    layer: "scenario",
    platforms: ["linux", "darwin"],
    id: "required-plugin-approve",
    reason: "Approve the named plugin in a terminal and create the project only after installation.",
    run: (context) =>
      Effect.gen(function* () {
        const fixture = yield* requiredPluginFixture(context);
        const { exit, prompts, text } = yield* createInTerminal(fixture, ["y\r"]);
        expect(exit, text).toBe(0);
        expect(prompts, text).toBe(1);
        expect(text).toContain(`Trust ${requiredPlugin}@${pluginVersion} as host code?`);
        expect(text).toContain("TRUSTED HOST CODE");
        expect(text.replaceAll("\r\n", "\n")).toContain(`${installedPluginMessage}\n${templateMessage}`);
        expect(yield* Effect.promise(() => Bun.file(join(fixture.destination, "README")).text())).toBe(
          "created\n",
        );
        const registry: unknown = yield* Effect.promise(() => Bun.file(fixture.registry).json());
        expect(registry).toMatchObject({ [requiredPlugin]: { version: pluginVersion } });
      }),
  },
  {
    tags: ["cli", "template", "plugins"],
    layer: "scenario",
    platforms: ["linux", "darwin"],
    id: "required-plugin-decline",
    reason: "Reject the install and leave the project untouched when the user takes the default No.",
    run: (context) =>
      Effect.gen(function* () {
        const fixture = yield* requiredPluginFixture(context);
        const { exit, prompts, text } = yield* createInTerminal(fixture, ["\r"]);
        expect(exit, text).toBe(1);
        expect(prompts, text).toBe(1);
        expect(text).toMatch(/^code: PluginTrustRequiredError\r?$/mu);
        expect(text).toMatch(/^reason: declined\r?$/mu);
        expect(text).toContain(
          `Review ${requiredPlugin}, then retry and approve it, or install it first with \`lando plugin:add ${requiredPlugin} --trust\`.`,
        );
        expect(text).not.toContain("lando plugin:trust");
        yield* expectMissing(
          fixture.destination,
          fixture.registry,
          fixture.pluginsRoot,
          join(fixture.pluginsRoot, requiredPlugin),
          join(fixture.pluginsRoot, requiredPlugin, pluginVersion),
        );
      }),
  },
  {
    tags: ["cli", "template", "plugins"],
    layer: "scenario",
    platforms: ["linux", "darwin"],
    id: "required-plugin-inactive-retry",
    reason: "Report a failed activation and refuse a retry without prompting or fetching again.",
    run: (context) =>
      Effect.gen(function* () {
        const fixture = yield* requiredPluginFixture(context, [
          { name: requiredPlugin, entry: "missing.js" },
        ]);
        const first = yield* createInTerminal(fixture, ["y\r"]);
        expect(first.exit, first.text).toBe(1);
        expect(first.prompts, first.text).toBe(1);
        const loadFailures = (text: string) =>
          text.split(/\r?\n/u).filter((line) => line.startsWith(`Failed to import plugin ${requiredPlugin}`));
        const [firstFailure, ...repeated] = loadFailures(first.text);
        expect(firstFailure, first.text).toContain("missing.js");
        expect(repeated, first.text).toEqual([]);
        const registry: unknown = yield* Effect.promise(() => Bun.file(fixture.registry).json());
        expect(registry).toMatchObject({ [requiredPlugin]: { version: pluginVersion } });
        yield* expectMissing(fixture.destination);

        const previousRequests = [...fixture.requests];
        const retry = yield* createInTerminal(fixture, []);
        expect(retry.exit, retry.text).toBe(1);
        expect(retry.prompts, retry.text).toBe(0);
        expect(loadFailures(retry.text), retry.text).toEqual(loadFailures(first.text));
        for (const { text } of [first, retry]) {
          expect(text.split(/\r?\n/u)).toContain(
            `Required plugin ${requiredPlugin} is installed but did not load.`,
          );
          expect(text).toMatch(/^code: TemplateRequirementError\r?$/mu);
          expect(text).toContain(`lando plugin:remove ${requiredPlugin}`);
        }
        const machineRetry = yield* context.runCli(["create", ...templateArgs, "--format=json"], {
          env: fixture.env,
        });
        expect(machineRetry.exitCode, machineRetry.stdout + machineRetry.stderr).toBe(1);
        const envelope: unknown = JSON.parse(machineRetry.stdout);
        expect(envelope, machineRetry.stdout).toMatchObject({
          error: { _tag: "TemplateRequirementError", cause: { _tag: "PluginLoadError" } },
        });
        expect(fixture.requests).toEqual(previousRequests);
        yield* expectMissing(fixture.destination);
      }),
  },
  {
    tags: ["cli", "template", "plugins"],
    layer: "scenario",
    platforms: ["linux", "darwin"],
    id: "required-plugin-checkpoint-policy",
    reason: "Refuse nested checkpoint output before prompting for or installing a missing plugin.",
    run: (context) =>
      Effect.gen(function* () {
        const fixture = yield* requiredPluginFixture(context);
        const nested = join(fixture.cwd, "starter", "files", "sub");
        const license = join(fixture.destination, "LICENSE");
        yield* Effect.promise(async () => {
          await mkdir(nested, { recursive: true });
          await mkdir(fixture.destination);
          await Promise.all([
            writeFile(join(nested, "README"), "Nested output\n"),
            writeFile(license, "Existing license\n"),
          ]);
        });
        const { exit, prompts, text } = yield* createInTerminal(
          fixture,
          [],
          ["create", ...templateArgs, "--checkpoint-for-export", "--approve-export-file", "LICENSE"],
        );
        expect(exit, text).toBe(1);
        expect(prompts, text).toBe(0);
        expect(text).toContain(
          "Checkpoint-approved creation requires new, publicly readable static root files.",
        );
        expect(fixture.requests).toEqual([]);
        expect(yield* Effect.promise(() => readdir(fixture.destination))).toEqual(["LICENSE"]);
        expect(yield* Effect.promise(() => readFile(license, "utf8"))).toBe("Existing license\n");
        yield* expectMissing(fixture.registry, join(fixture.pluginsRoot, requiredPlugin, pluginVersion));
      }),
  },
  {
    tags: ["cli", "template", "plugins"],
    layer: "scenario",
    platforms: ["linux", "darwin"],
    id: "required-plugin-plan-failure",
    reason: "Report an invalid file expression before prompting for or downloading a missing plugin.",
    run: (context) =>
      Effect.gen(function* () {
        const fixture = yield* requiredPluginFixture(context);
        yield* Effect.promise(() =>
          writeFile(join(fixture.cwd, "starter", "files", "broken.txt.tmpl"), "{{ if }}\n"),
        );

        const { exit, prompts, text } = yield* createInTerminal(fixture, []);
        expect(exit, text).toBe(1);
        expect(prompts, text).toBe(0);
        expect(text).toMatch(/^code: TemplateManifestError\r?$/mu);
        expect(text).toContain("Cannot compile broken.txt.tmpl");
        expect(fixture.requests).toEqual([]);
        yield* expectMissing(
          fixture.destination,
          fixture.registry,
          fixture.pluginsRoot,
          join(fixture.pluginsRoot, requiredPlugin),
          join(fixture.pluginsRoot, requiredPlugin, pluginVersion),
        );
      }),
  },
  {
    tags: ["cli", "template", "plugins"],
    layer: "scenario",
    platforms: ["linux", "darwin"],
    id: "required-plugin-no-install",
    reason: "Preview, validation, and prompt-bypassing flags refuse missing plugins without registry access.",
    timeout: 120_000,
    run: (context) =>
      Effect.gen(function* () {
        const fixture = yield* requiredPluginFixture(context);
        for (const args of [
          ["create", ...templateArgs, "--dry-run"],
          ["templates:validate", ...templateArgs],
          ["create", ...templateArgs, "--no-interactive"],
          ["create", ...templateArgs, "--interactive", "--no-interactive"],
          ["create", ...templateArgs, "--yes"],
          ["create", ...templateArgs, "--trust"],
        ]) {
          const { exit, prompts, text } = yield* createInTerminal(fixture, [], args);
          expect(exit, `${args.join(" ")}:\n${text}`).toBe(1);
          expect(prompts, `${args.join(" ")}:\n${text}`).toBe(0);
          expect(text).toContain(`lando plugin:add ${requiredPlugin}`);
          const { exitCode, stdout } = yield* context.runCli([...args, "--format=json"], {
            env: fixture.env,
          });
          expect(exitCode, stdout).toBe(1);
          const result: unknown = JSON.parse(stdout);
          expect(result).toMatchObject({
            error: {
              _tag: "TemplateRequirementError",
              message: `This template requires plugin ${requiredPlugin}.`,
              remediation: `Run lando plugin:add ${requiredPlugin} and retry.`,
            },
          });
          expect(fixture.requests).toEqual([]);
          yield* expectMissing(
            fixture.destination,
            fixture.registry,
            join(fixture.pluginsRoot, requiredPlugin, pluginVersion),
          );
        }
      }),
  },
  {
    tags: ["cli", "template", "plugins"],
    layer: "scenario",
    platforms: ["linux", "darwin"],
    id: "required-plugin-second-decline",
    reason: "Keep the first plugin installed and report the second plugin's trust refusal.",
    run: (context) =>
      Effect.gen(function* () {
        const fixture = yield* requiredPluginFixture(context, [
          { name: requiredPlugin },
          { name: secondPlugin },
        ]);
        const { exit, prompts, text } = yield* createInTerminal(fixture, ["y\r", "\r"]);
        expect(exit, text).toBe(1);
        expect(prompts, text).toBe(2);
        expect(text).toContain(`Trust ${secondPlugin}@${pluginVersion} as host code?`);
        expect(text).toContain("TRUSTED HOST CODE");
        expect(text).toMatch(/^code: PluginTrustRequiredError\r?$/mu);
        expect(text.split(/\r?\n/u)).toContain(`plugin: ${secondPlugin}`);
        expect(text).toMatch(/^reason: declined\r?$/mu);
        const registry: unknown = yield* Effect.promise(() => Bun.file(fixture.registry).json());
        expect(registry).toMatchObject({ [requiredPlugin]: { version: pluginVersion } });
        expect(registry).not.toHaveProperty([secondPlugin]);
        yield* expectMissing(fixture.destination, join(fixture.pluginsRoot, secondPlugin, pluginVersion));
      }),
  },
  {
    tags: ["cli", "template", "plugins"],
    layer: "scenario",
    platforms: ["linux", "darwin"],
    id: "required-plugin-postinstall",
    reason: "Warn about postinstall before approval and keep the script's output in the installed package.",
    run: (context) =>
      Effect.gen(function* () {
        const fixture = yield* requiredPluginFixture(context, [
          { name: requiredPlugin, postinstall: "echo ran > postinstall-ran" },
        ]);
        const { exit, prompts, text } = yield* createInTerminal(fixture, ["y\r"]);
        expect(exit, text).toBe(0);
        expect(prompts, text).toBe(1);
        expect(text).toContain("starting with its postinstall script");
        expect(text).toContain("Postinstall script: echo ran > postinstall-ran");
        expect(text.replaceAll("\r\n", "\n")).toContain(`${installedPluginMessage}\n${templateMessage}`);
        const marker = join(fixture.pluginsRoot, requiredPlugin, pluginVersion, "postinstall-ran");
        expect(yield* Effect.promise(() => Bun.file(marker).text())).toBe("ran\n");
        expect(yield* Effect.promise(() => Bun.file(join(fixture.destination, "README")).text())).toBe(
          "created\n",
        );
      }),
  },
  {
    id: "template-project-context",
    reason: "Preview and validate a missing destination without reading from the working directory.",
    tags: ["cli", "template"],
    layer: "scenario",
    timeout: 60_000,
    run: (context) =>
      Effect.gen(function* () {
        const manifest = `id: starter
title: Starter
description: Inspect the destination
version: 1.0.0
`;
        const { root, setManifest, invoke } = yield* prepareStarter(context, manifest, {});
        const occupied = join(root, "occupied");
        yield* Effect.promise(async () => {
          await mkdir(occupied);
          for (const [directory, marker] of [
            [root, "caller"],
            [join(root, "starter"), "template"],
            [occupied, "destination"],
          ] as const) {
            await writeFile(join(directory, ".lando.yml"), `name: ${marker}\n`);
            await writeFile(join(directory, "input.txt"), marker);
          }
          await writeFile(
            join(root, "starter", "files", "README.md.tmpl"),
            '{{ if fs.exists("input.txt") }}{{ text(load("input.txt")) }}{{ else }}' +
              '{{ default(project.landofile.name, "new") }}:{{ length(glob("**/*.txt")) }}{{ end }}\n',
          );
        });
        const { result: preview } = yield* invoke(0, "create", "missing", "--dry-run", "--yes");
        const { result: validation } = yield* invoke(0, "templates:validate", "missing", "--yes");
        expect(validation).toEqual(preview);
        expect(preview).toMatchObject({
          status: "planned",
          mode: "new",
          files: [{ path: "README.md", action: "render", digest: sha256Hex("new:0\n") }],
        });
        yield* expectMissing(join(root, "missing"));

        expect((yield* invoke(1, "create", "occupied", "--yes")).error._tag).toBe("TemplateTargetError");
        yield* Effect.promise(async () => {
          expect((await readdir(occupied)).sort()).toEqual([".lando.yml", "input.txt"]);
          expect(await readFile(join(occupied, "input.txt"), "utf8")).toBe("destination");
          expect(await readFile(join(occupied, ".lando.yml"), "utf8")).toBe("name: destination\n");
        });

        yield* setManifest(`${manifest}target: existing\n`);
        const { error } = yield* invoke(1, "templates:validate", "missing", "--yes");
        expect(error._tag).toBe("TemplateTargetError");
        yield* expectMissing(join(root, "missing"));
      }),
  },
  {
    tags: ["cli", "template"],
    layer: "scenario",
    platforms: ["linux", "darwin"],
    id: "index-template-beside-bundled-name",
    reason: "List and pick a reviewed template that has the same name as a bundled one.",
    run: ({ testDir }) =>
      Effect.gen(function* () {
        const { env, requests } = yield* serveReviewedHugo(testDir);
        const terminal = { cwd: testDir, env };

        const list = yield* createInTerminal(terminal, [], ["templates", "--format=json"]);
        expect(list.exit, list.text).toBe(0);
        const { result, warnings } = JSON.parse(list.text);
        expect(result.templates).toContainEqual({ id: "hugo", title: "Hugo site" });
        expect(result.templates.at(-1)).toEqual({ id: "index:hugo", title: reviewedHugoTitle });
        expect(warnings).toEqual([]);

        const question = "(value or index): ";
        const picked = yield* createInTerminal(
          { ...terminal, columns: 40 },
          ["index:hugo\r"],
          ["create"],
          question,
        );
        expect(picked.prompts).toBe(1);
        const beforeChoice = picked.text.split(question, 1).join("");
        expect(beforeChoice).toMatch(/^ +\d+\) Hugo site \(hugo\)\r?$/mu);
        expect(beforeChoice).toMatch(/^ +\d+\) index:hugo \(Reviewed Hugo site/mu);
        // The fixture serves no repository, so only a pick of the reviewed source fails here.
        expect(picked.exit, picked.text).toBe(1);
        expect(picked.text).toMatch(/^code: TemplateSourceError\r?$/mu);
        expect(requests.some((path) => path.startsWith("/reviewed.git/"))).toBe(true);
      }),
  },
  {
    tags: ["cli", "template"],
    layer: "scenario",
    platforms: ["linux", "darwin"],
    id: "mistyped-template-name",
    reason: "Suggest a working ID for a mistyped name without contacting the reviewed index.",
    run: ({ testDir }) =>
      Effect.gen(function* () {
        const { env, requests } = yield* serveReviewedHugo(testDir);
        const { exit, text } = yield* createInTerminal(
          { cwd: testDir, env },
          [],
          ["create", "hugoo", "site", "--format=json"],
        );
        expect(exit, text).toBe(1);
        const { error } = JSON.parse(text);
        expect(error).toMatchObject({ _tag: "TemplateSourceError", kind: "unknown-template" });
        expect(error.remediation).toContain("Did you mean hugo?");
        expect(requests).toEqual([]);
        yield* expectMissing(join(testDir, "site"));
      }),
  },
  {
    tags: ["cli", "template"],
    layer: "scenario",
    platforms: ["linux", "darwin"],
    id: "template-index-unavailable",
    reason: "List bundled templates and warn why the reviewed index could not be loaded.",
    run: ({ testDir }) =>
      Effect.gen(function* () {
        const { env, requests } = yield* serveReviewedHugo(testDir);
        // A conf root without `sources.indexUrl` selects the default index, which the proxy serves.
        const refused = yield* createInTerminal(
          {
            cwd: testDir,
            env: {
              ...env,
              LANDO_USER_CONF_ROOT: join(testDir, "default-conf"),
              HTTPS_PROXY: "http://user:hunter2@127.0.0.1:9",
            },
          },
          [],
          ["templates", "--format=json"],
        );
        expect(refused.exit, refused.text).toBe(0);
        expect(refused.text).not.toContain("hunter2");
        const { result, warnings } = JSON.parse(refused.text);
        expect(result.templates).toContainEqual({ id: "hugo", title: "Hugo site" });
        expect(warnings).toHaveLength(1);
        expect(warnings[0]).toMatchObject({
          code: "LANDO_TEMPLATE_INDEX_UNAVAILABLE",
          context: { kind: "index-unavailable", reason: "connection-refused" },
        });
        expect(warnings[0].message).toContain("the connection was refused");

        const { LANDO_NETWORK_CA_CERTS: _trusted, ...untrusted } = env;
        const human = yield* createInTerminal({ cwd: testDir, env: untrusted }, [], ["templates"]);
        expect(human.exit, human.text).toBe(0);
        expect(human.text.replaceAll(/\s+/gu, " ")).toContain(
          "Supply the issuer CA through network.ca.certs or LANDO_NETWORK_CA_CERTS.",
        );
        expect(human.text).toContain("Hugo site");
        expect(requests).toEqual([]);
      }),
  },
  {
    id: "template-acquisition-events",
    reason:
      "Describe observes only the outer acquisition, including when a local template inherits a bundled one.",
    tags: ["cli", "template"],
    layer: "scenario",
    run: (context) =>
      Effect.gen(function* () {
        const root = context.testDir;
        yield* Effect.promise(async () => {
          await mkdir(join(root, "local"));
          await mkdir(join(root, "malformed"));
          await writeFile(
            join(root, "local", "template.yml"),
            "id: local-module\ntitle: Local module\ndescription: Fixture module.\nversion: 1.0.0\nextends: drupal-module\n",
          );
          await writeFile(join(root, "malformed", "template.yml"), "id: [");
        });

        for (const fixture of [
          { ref: "drupal-module", kind: "bundled", id: "drupal-module" },
          { ref: "./local", kind: "local", id: "local-module" },
          { ref: "./malformed", kind: "local", id: undefined },
        ]) {
          const run = yield* context.runCli([
            "lando",
            "create",
            fixture.ref,
            "destination",
            "--describe",
            "--format=json",
          ]);
          expect(run.exitCode, run.stdout + run.stderr).toBe(fixture.id === undefined ? 1 : 0);
          const response = JSON.parse(run.stdout);
          if (fixture.id === undefined) {
            expect(response.error._tag).toBe("TemplateManifestError");
          } else {
            expect(response.result).toMatchObject({
              source: { kind: fixture.kind },
              template: { id: fixture.id },
            });
          }

          const events = run.events.filter((event) => "scope" in event && event.scope === "template");
          expect(events.map(({ timestamp: _timestamp, ...event }) => event)).toEqual([
            { _tag: "pre-template-acquire", scope: "template", sourceKind: fixture.kind },
            {
              _tag: "post-template-acquire",
              scope: "template",
              sourceKind: fixture.kind,
              outcome: fixture.id === undefined ? "failure" : "success",
            },
          ]);
          expect(Schema.is(Schema.Tuple([TemplateEvent, TemplateEvent]))(events)).toBe(true);
          yield* expectMissing(join(root, "destination"));
        }
      }),
  },
  {
    id: "nested-template-answers",
    reason: "Answer parent and child questions independently.",
    tags: ["cli", "template"],
    layer: "scenario",
    timeout: 60_000,
    run: (context) =>
      Effect.gen(function* () {
        const answers = { project: "News", "module.project": "site_news" };
        const { root, setManifest, invoke } = yield* prepareStarter(context, starterManifest, answers);
        const destination = join(root, "news-site");
        const { questions, steps } = (yield* invoke(0, "templates:describe")).result;
        expect(questions).toMatchObject([
          { name: "project", address: "project", flag: "project" },
          { name: "project", address: "module.project", type: "text" },
        ]);
        expect(questions[1]).not.toHaveProperty("flag");
        expect(steps[1]).toEqual({ id: "module", template: "drupal-module" });

        const create = (exit: number, ...args: string[]) =>
          invoke(exit, "create", "news-site", "--yes", ...args);
        const flags = ["--project=News", "--answer", "module.project=site_news"];
        const { result: plan } = yield* create(0, ...flags, "--dry-run");
        expect(plan).toMatchObject({
          status: "planned",
          destination,
          answers,
          messages: ["Site News"],
          steps: [
            { kind: "files", status: "planned" },
            { id: "module", kind: "template", status: "planned" },
            { id: "module.1", kind: "files", status: "planned" },
            { kind: "message", status: "planned" },
          ],
        });
        const { result: validation } = yield* invoke(
          0,
          "templates:validate",
          "news-site",
          "--answers",
          "answers.json",
        );
        expect(validation).toEqual(plan);
        yield* expectMissing(destination);

        for (const [args, diagnostic] of [
          [["--answer", "other.project=name"], "other.project"],
          [["--module.project=name"], "--module.project"],
          [["--answer", "module.project=Not-Valid"], "--answer module.project="],
        ] as const) {
          const { error } = yield* create(1, "--project=News", ...args);
          expect(JSON.stringify(error)).toContain(diagnostic);
        }
        yield* expectMissing(destination);

        const { result: applied } = yield* create(0, "--answers", "answers.json");
        const { approval: _approval, ...planned } = plan;
        expect(applied).toEqual({
          ...planned,
          status: "created",
          steps: plan.steps.map((step: { id: string; kind: string }) => ({ ...step, status: "completed" })),
          consent: "exempt",
          started: false,
        });
        const files = [
          ["README.md", "# News\n"],
          ["site_news.info.yml", "name: 'site_news'\ntype: module\ncore_version_requirement: ^11 || ^12\n"],
        ] as const;
        expect(plan.files).toEqual(
          files.map(([path, text]) => ({
            path,
            action: "render",
            digest: sha256Hex(text),
            byteLength: new TextEncoder().encode(text).byteLength,
            mode: "0644",
            replaced: false,
          })),
        );
        for (const [path, text] of files)
          expect(yield* Effect.promise(() => readFile(join(destination, path), "utf8"))).toBe(text);

        const second = `${starterManifest}  - id: extra
    template: drupal-module
    when: '{{ answers.project == "News" }}'
`;
        const pair = (exit: number, name: string) =>
          invoke(exit, "create", "other", ...flags, "--answer", `extra.project=${name}`, "--dry-run");
        yield* setManifest(second);
        const { result: shared } = yield* pair(0, "other_news");
        expect(shared.files.map(({ path }: { path: string }) => path)).toEqual([
          "README.md",
          "site_news.info.yml",
          "other_news.info.yml",
        ]);
        const { result, warnings } = yield* invoke(
          0,
          "create",
          "other",
          "--project=Blog",
          "--answer",
          "extra.project=Not-Valid",
          "--dry-run",
        );
        expect(result.answers).toEqual({ project: "Blog", "module.project": "other" });
        expect(result.steps.slice(-2)).toEqual([
          { id: "extra", kind: "template", status: "skipped" },
          { id: "extra.1", kind: "files", status: "skipped" },
        ]);
        expect(warnings).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              code: "LANDO_TEMPLATE_ANSWER_IGNORED",
              context: { question: "extra.project" },
            }),
          ]),
        );
        yield* setManifest(`${second}    instance: sidebar\n`);
        const { error: clash } = yield* invoke(
          1,
          "create",
          "other",
          ...flags,
          "--answer",
          "extra.project=site_news",
        );
        expect(clash).toMatchObject({ _tag: "TemplateConflictError", path: "site_news.info.yml" });
        const { result: distinct } = yield* pair(0, "other_news");
        expect(distinct.answers).toEqual({
          ...answers,
          "extra.project": "other_news",
        });
        yield* expectMissing(join(root, "other"));

        for (const invalid of [
          starterManifest.replace("drupal-module", "missing-template"),
          `${starterManifest}  - id: module.1\n    message: Duplicate step ID\n`,
        ]) {
          yield* setManifest(invalid);
          const { error } = yield* invoke(1, "create", "--describe");
          expect(error._tag).toBe("TemplateManifestError");
        }
      }),
  },
  {
    id: "validate-runs-checks-preview-does-not",
    reason: "templates:validate evaluates declared checks while create --dry-run stops before them.",
    tags: ["cli", "template"],
    layer: "scenario",
    timeout: 60_000,
    run: (context) =>
      Effect.gen(function* () {
        const manifest = `id: starter
title: Starter
description: Checked template
version: 1.0.0
checks:
  - assert: '{{ false }}'
    message: Choose valid answers.
`;
        const { root, invoke } = yield* prepareStarter(context, manifest, {});
        yield* Effect.promise(() => writeFile(join(root, "starter", "files", "README.md.tmpl"), "Static\n"));
        const { error } = yield* invoke(1, "templates:validate", "missing", "--yes");
        expect(error).toMatchObject({
          _tag: "TemplateRequirementError",
          message: "Choose valid answers.",
        });
        const { result } = yield* invoke(0, "create", "missing", "--dry-run", "--yes");
        expect(result.files).toContainEqual(expect.objectContaining({ path: "README.md" }));
        yield* expectMissing(join(root, "missing"));
      }),
  },
  {
    id: "template-detect-and-declared-conflicts",
    reason: "A detected requirement is skipped, and a declared conflict refuses before writing.",
    tags: ["cli", "template"],
    layer: "scenario",
    timeout: 60_000,
    run: (context) =>
      Effect.gen(function* () {
        const header = `id: starter
title: Starter
description: Build on a base
version: 1.0.0
`;
        const { root, setManifest, invoke } = yield* prepareStarter(
          context,
          `${header}requires:\n  templates:\n    - ./base\n`,
          {},
        );
        const base = join(root, "starter", "base");
        const setDetect = (detect: string) =>
          Effect.promise(() =>
            writeFile(
              join(base, "template.yml"),
              `id: base\ntitle: Base\ndescription: Add package.json\nversion: 1.0.0\ndetect: '${detect}'\n`,
            ),
          );
        yield* Effect.promise(async () => {
          await writeFile(join(root, "starter", "files", "README.md.tmpl"), "Static\n");
          await mkdir(join(base, "files"), { recursive: true });
          await writeFile(join(base, "files", "package.json"), '{"name":"base"}\n');
        });
        const preview = (exit: number, command = "create") =>
          invoke(exit, command, "site", ...(command === "create" ? ["--dry-run"] : []), "--yes");
        const files = (result: { files: readonly { path: string }[] }) =>
          result.files.map(({ path }) => path);

        // A new destination has no package.json, so the base is applied first.
        yield* setDetect('{{ fs.exists("package.json") }}');
        const { result: applied } = yield* preview(0);
        expect(applied.steps).toContainEqual(expect.objectContaining({ id: "require-1", status: "planned" }));
        expect(files(applied)).toEqual(["package.json", "README.md"]);
        // A requirement whose detect is true counts as present and is skipped.
        yield* setDetect("{{ true }}");
        const { result: detected } = yield* preview(0);
        expect(detected.steps).toContainEqual(
          expect.objectContaining({ id: "require-1", status: "skipped" }),
        );
        expect(files(detected)).toEqual(["README.md"]);

        // A declared conflict refuses when its detect is true, in every operation.
        yield* setManifest(`${header}conflicts:\n  - ./base\n`);
        for (const command of ["create", "templates:validate"]) {
          const { error } = yield* preview(1, command);
          expect(error).toMatchObject({
            _tag: "TemplateRequirementError",
            message: "Template starter conflicts with ./base.",
          });
        }
        expect((yield* invoke(1, "create", "site", "--yes")).error._tag).toBe("TemplateRequirementError");
        yield* expectMissing(join(root, "site"));
        // Neither selected nor detected: no conflict.
        yield* setDetect('{{ fs.exists("package.json") }}');
        const { result: clear } = yield* preview(0, "templates:validate");
        expect(files(clear)).toEqual(["README.md"]);
        yield* expectMissing(join(root, "site"));
      }),
  },
  {
    id: "template-input-admission",
    reason:
      "Refuse bad input before acquisition, never prompt for machine output, and leave --answers unread for --describe.",
    tags: ["cli", "template"],
    layer: "scenario",
    timeout: 60_000,
    run: (context) =>
      Effect.gen(function* () {
        const manifest = `id: starter
title: Starter
description: One required question
version: 1.0.0
questions:
  - name: title
    type: text
    message: Page title
`;
        const { root, invoke } = yield* prepareStarter(context, manifest, {});
        const site = join(root, "site");

        const missingRepository = Bun.pathToFileURL(join(root, "no-repository")).href;
        const duplicate = yield* context.runCli([
          "lando",
          "create",
          `${missingRepository}@${"0".repeat(40)}`,
          "site",
          "--answer",
          "title=One",
          "--answer",
          "title=Two",
          "--format=json",
        ]);
        expect(duplicate.exitCode, duplicate.stdout).toBe(2);
        expect(JSON.parse(duplicate.stdout).error).toMatchObject({
          _tag: "CommandInputValidationError",
          target: "apps:create",
          field: "answer",
        });
        const { error: validateDuplicate } = yield* invoke(
          2,
          "templates:validate",
          "site",
          "--answer",
          "title=One",
          "--answer",
          "title=Two",
        );
        expect(validateDuplicate).toMatchObject({
          _tag: "CommandInputValidationError",
          target: "meta:templates:validate",
          field: "answer",
        });

        const yaml = yield* context.runCli(["lando", "create", "./starter", "site", "--format=yaml"]);
        expect(yaml.exitCode, yaml.stdout).toBe(1);
        expect(Bun.YAML.parse(yaml.stdout)).toMatchObject({
          ok: false,
          error: { _tag: "InteractionRequiredError", promptName: "title" },
        });
        const conflicting = yield* invoke(1, "create", "site", "--interactive", "--no-interactive");
        expect(conflicting.error).toMatchObject({ _tag: "InteractionRequiredError", promptName: "title" });

        const { error: extraDestination } = yield* invoke(1, "templates:validate", "one", "two");
        expect(extraDestination).toMatchObject({
          message: "Expected only one destination.",
          commandId: "meta:templates:validate",
        });
        const { error: describedExtra } = yield* invoke(1, "create", "one", "two", "--describe");
        expect(describedExtra).toMatchObject({
          message: "Expected only one destination.",
          commandId: "apps:create",
        });

        const { result: described } = yield* invoke(0, "create", "--describe");
        expect(described).toMatchObject({ status: "described", template: { id: "starter" } });
        yield* Effect.promise(() => writeFile(join(root, "unreadable.json"), "{", { mode: 0o000 }));
        for (const file of ["missing.json", "unreadable.json"]) {
          const { result } = yield* invoke(0, "create", "--describe", "--answers", file);
          expect(result).toEqual(described);
        }
        yield* expectMissing(site, join(root, "one"), join(root, "two"));
      }),
  },
  {
    id: "template-default-destination",
    reason: "Without a destination, every source creates a folder named by --name or the template ID.",
    tags: ["cli", "template"],
    layer: "scenario",
    timeout: 60_000,
    run: (context) =>
      Effect.gen(function* () {
        const manifest = `id: site-starter
title: Site starter
description: Default destination
version: 1.0.0
`;
        const { root, invoke } = yield* prepareStarter(context, manifest, {});
        yield* Effect.promise(() => writeFile(join(root, "starter", "files", "README.md.tmpl"), "Static\n"));
        // `host` holds the scenario's Lando data roots, which a run may create.
        const entries = () =>
          Effect.promise(async () => (await readdir(root)).filter((entry) => entry !== "host").sort());
        const before = yield* entries();

        const { result: local } = yield* invoke(0, "create", "--yes");
        expect(local).toMatchObject({ status: "created", destination: join(root, "site-starter") });
        expect(yield* entries()).toEqual([...before, "site-starter"].sort());
        expect(yield* Effect.promise(() => readFile(join(root, "site-starter", "README.md"), "utf8"))).toBe(
          "Static\n",
        );

        const bundled = yield* context.runCli(["lando", "create", "drupal-module", "--yes", "--format=json"]);
        expect(bundled.exitCode, bundled.stdout).toBe(0);
        expect(JSON.parse(bundled.stdout).result).toMatchObject({
          status: "created",
          source: { kind: "bundled" },
          destination: join(root, "drupal-module"),
        });
        expect(yield* entries()).toEqual([...before, "drupal-module", "site-starter"].sort());

        const { result: named } = yield* invoke(0, "create", "--name", "named", "--yes");
        expect(named).toMatchObject({ destination: join(root, "named"), instance: "named" });

        const { error: here } = yield* invoke(1, "create", ".", "--yes");
        expect(here).toMatchObject({ _tag: "TemplateTargetError", destination: root });
        expect(yield* entries()).toEqual([...before, "drupal-module", "named", "site-starter"].sort());
      }),
  },
  {
    id: "template-questions-keep-declared-choices",
    reason: "A template question accepts every declared choice, whatever earlier questions answered.",
    tags: ["cli", "template"],
    layer: "scenario",
    timeout: 60_000,
    run: (context) =>
      Effect.gen(function* () {
        const manifest = `id: starter
title: Starter
description: PHP and Composer choices
version: 1.0.0
questions:
  - name: php
    type: select
    message: PHP version
    choices: ['8.4', '8.5']
  - name: composer
    type: select
    message: Composer version
    choices: ['2', '2.7.7']
`;
        const { root, invoke } = yield* prepareStarter(context, manifest, {});
        yield* Effect.promise(() => writeFile(join(root, "starter", "files", "README.md.tmpl"), "Static\n"));
        const { result } = yield* invoke(
          0,
          "create",
          "site",
          "--answer",
          "php=8.5",
          "--answer",
          "composer=2.7.7",
          "--dry-run",
        );
        expect(result.answers).toEqual({ php: "8.5", composer: "2.7.7" });
      }),
  },
  {
    id: "mapped-template-answers",
    reason: "Derive a child answer from the parent and refuse overrides.",
    tags: ["cli", "template"],
    layer: "scenario",
    timeout: 60_000,
    run: (context) =>
      Effect.gen(function* () {
        const answers = { project: "News Site" };
        const { root, setManifest, invoke } = yield* prepareStarter(context, mappedManifest, answers);
        const destination = join(root, "mapped-site");
        yield* Effect.promise(() =>
          writeFile(
            join(root, "overrides.json"),
            JSON.stringify({ ...answers, "module.project": "ignored" }),
          ),
        );
        const create = (exit: number, ...args: string[]) => invoke(exit, "create", "mapped-site", ...args);
        const { result: description } = yield* invoke(0, "templates:describe");
        expect(description.questions).toMatchObject([
          { name: "project", address: "project", flag: "project" },
        ]);
        expect(description.questions).toHaveLength(1);
        expect(description.steps[1]).toMatchObject({
          id: "module",
          answers: { project: expect.stringContaining("answers.project") },
        });
        const { result: plan } = yield* create(0, "--project=News Site", "--dry-run");
        expect(plan).toMatchObject({
          answers: { project: "News Site", "module.project": "news_site" },
          messages: ["Site News Site"],
          files: [{ path: "README.md" }, { path: "news_site.info.yml" }],
          steps: [
            { id: "1", kind: "files" },
            { id: "module", kind: "template" },
            { id: "module.1", kind: "files" },
            { id: "3", kind: "message" },
          ],
        });
        const { result: validation } = yield* invoke(
          0,
          "templates:validate",
          "mapped-site",
          "--answers",
          "answers.json",
        );
        expect(validation).toEqual(plan);
        yield* expectMissing(destination);
        for (const args of [
          ["--project=News Site", "--answer", "module.project=override"],
          ["--answers", "overrides.json"],
        ]) {
          const { error } = yield* create(1, ...args);
          expect(error).toMatchObject({
            _tag: "InvalidCliInvocationError",
            message: expect.stringContaining("Question module.project is mapped"),
            remediation: expect.stringContaining("parent questions"),
          });
        }

        yield* setManifest(mappedManifest.replace(mappedExpression, "{{ answers.project }}"));
        const { error: invalid } = yield* create(1, "--project=News Site");
        expect(invalid.remediation).not.toContain("--answer module.project");
        expect(invalid).toMatchObject({
          _tag: "PromptValidationError",
          promptName: "module.project",
          remediation: expect.stringContaining("mapping for module.project"),
        });
        for (const [invalidManifest, diagnostic] of [
          [mappedManifest.replace("      project:", "      typo:"), "module.typo"],
          [mappedManifest.replace("answers.project),", "answers.unknown),"), "module.project"],
        ] as const) {
          yield* setManifest(invalidManifest);
          const { error } = yield* invoke(1, "templates:describe");
          expect(error).toMatchObject({
            _tag: "TemplateManifestError",
            message: expect.stringContaining(diagnostic),
          });
        }
        yield* setManifest(mappedManifest.replace(mappedExpression, "{{ project }}"));
        const { error: nonscalar } = yield* create(1, "--project=News Site");
        expect(nonscalar).toMatchObject({
          _tag: "TemplateManifestError",
          message: expect.stringContaining("Mapped answer module.project"),
        });

        yield* setManifest(
          mappedManifest
            .replace("    answers:\n", "    when: '{{ false }}'\n    answers:\n")
            .replace(mappedExpression, "{{ project.missing }}"),
        );
        const { result: skipped } = yield* create(0, "--project=News Site", "--dry-run");
        expect(skipped).toMatchObject({
          answers: { project: "News Site" },
          files: [{ path: "README.md" }],
          steps: [
            { status: "planned" },
            { id: "module", status: "skipped" },
            { id: "module.1", status: "skipped" },
            { status: "planned" },
          ],
        });
        expect(skipped.answers).not.toHaveProperty("module.project");

        yield* setManifest(
          `${mappedManifest}  - id: another\n    template: drupal-module\n    instance: sidebar\n`,
        );
        const { result: mixed } = yield* invoke(0, "templates:describe");
        expect(mixed.questions.map((question: { address: string }) => question.address)).toEqual([
          "project",
          "another.project",
        ]);
        const { result: second } = yield* create(
          0,
          "--project=News Site",
          "--answer",
          "another.project=sidebar",
          "--dry-run",
        );
        expect(second.answers).toEqual({
          project: "News Site",
          "module.project": "news_site",
          "another.project": "sidebar",
        });

        yield* setManifest(
          `id: starter\ntitle: Starter\ndescription: Duplicate generated ID\nversion: 1.0.0\nsteps:\n  - id: "1"\n    message: Duplicate implicit file step\n`,
        );
        const { error: duplicate } = yield* invoke(1, "templates:describe");
        expect(duplicate).toMatchObject({
          _tag: "TemplateManifestError",
          message: expect.stringContaining('"1"'),
        });
        yield* expectMissing(destination);

        yield* setManifest(mappedManifest);
        const { result: applied } = yield* create(0, "--project=News Site");
        const { approval: _approval, ...planned } = plan;
        expect(applied).toEqual({
          ...planned,
          status: "created",
          steps: plan.steps.map((step: { id: string }) => ({ ...step, status: "completed" })),
          consent: "exempt",
          started: false,
        });
        expect(yield* Effect.promise(() => readFile(join(destination, "README.md"), "utf8"))).toBe(
          "# News Site\n",
        );
        expect(
          yield* Effect.promise(() => readFile(join(destination, "news_site.info.yml"), "utf8")),
        ).toContain("name: 'news_site'");
      }),
  },
  {
    id: "inspect-approved-initial-checkpoint",
    reason: "Exercise the guide's standalone capture and inspection in separate CLI processes.",
    tags: ["cli", "template"],
    layer: "scenario",
    platforms: ["linux", "darwin"],
    timeout: 30_000,
    run: (context) =>
      Effect.gen(function* () {
        const root = yield* Effect.promise(() => realpath(context.testDir));
        const destination = join(root, "checkpoint-project");
        const readme = join(destination, "README.md");
        const journal = join(
          root,
          "host",
          "data",
          "template-runs",
          appIdentityKey("owner", destination),
          "journal.json",
        );
        yield* Effect.promise(async () => {
          await mkdir(destination);
          await writeFile(readme, "Fixture checkpoint contents\n");
          await chmod(readme, 0o644);
        });

        const capture = yield* context.startCli([
          "lando",
          "create",
          "--capture-export-checkpoint",
          destination,
          "--approve-export-file",
          "README.md",
          "--format=json",
        ]);
        const captured = yield* capture.result;
        expect(captured.exitCode, captured.stdout + captured.stderr).toBe(0);

        // A live edit distinguishes verification of the saved mode from a worktree probe.
        yield* Effect.promise(async () => {
          await writeFile(readme, "Fixture edit after capture\n");
          await chmod(readme, 0o600);
        });
        const before = yield* Effect.promise(() => stat(readme, { bigint: true }));
        const journalBytes = yield* Effect.promise(() => readFile(journal));
        const inspection = yield* context.startCli([
          "lando",
          "create",
          "--inspect-checkpoint",
          destination,
          "--format=json",
        ]);
        const inspected = yield* inspection.result;
        expect(inspected.exitCode, inspected.stdout + inspected.stderr).toBe(0);
        expect(JSON.parse(inspected.stdout).result).toMatchObject({
          inspection: "verified",
          phase: "captured",
          entries: [{ kind: "file", path: "README.md", mode: 0o644 }],
          exportScope: { status: "authorized", allowed: 1 },
        });
        expect(inspected.stdout).not.toContain("Fixture checkpoint contents");
        expect(inspected.stdout).not.toContain("Fixture edit after capture");
        expect(yield* Effect.promise(() => readFile(journal))).toEqual(journalBytes);
        expect(yield* Effect.promise(() => readdir(destination))).toEqual(["README.md"]);
        expect(yield* Effect.promise(() => readFile(readme, "utf8"))).toBe("Fixture edit after capture\n");
        expect(yield* Effect.promise(() => stat(readme, { bigint: true }))).toMatchObject({
          ino: before.ino,
          mode: before.mode,
          mtimeNs: before.mtimeNs,
        });
      }),
  },
  {
    id: "git-template-unfinished-run",
    reason: "Prove preview and apply leave unfinished destination state untouched.",
    tags: ["cli", "template", "git"],
    layer: "scenario",
    timeout: 60_000,
    run: (context) =>
      Effect.gen(function* () {
        const root = yield* Effect.promise(() => realpath(context.testDir));
        const locator = yield* Effect.promise(() => createGitTemplate(root));
        const destination = join(root, "project");
        const clean = join(root, "other");
        const dataRoot = join(root, "data");
        const paths = makeLandoPaths({ userDataRoot: dataRoot });
        const runs = join(dataRoot, "template-runs");
        const runDir = join(runs, appIdentityKey("owner", destination));
        const journal = join(runDir, "journal.json");
        const snapshot = join(runDir, "snapshot.git");
        const readJournal = Effect.promise(() => readFile(journal, "utf8"));
        const run = (target: string, ...flags: string[]) =>
          context.runCli(["lando", "create", locator, target, ...flags, "--format=json"], {
            env: { LANDO_USER_DATA_ROOT: dataRoot },
          });

        const preview = yield* run(clean, "--dry-run", "--answer", "title=Welcome");
        expect(preview.exitCode, preview.stdout).toBe(0);
        expect(JSON.parse(preview.stdout).result).toMatchObject({ status: "planned" });
        yield* expectMissing(clean, runs);

        yield* withTemplateRunJournal(destination, (handle) =>
          handle.start({
            inputs: {
              mode: "new",
              templateDigest: sha256Hex("fixture-template"),
              planDigest: sha256Hex("fixture-plan"),
              answerDigest: sha256Hex("fixture-answers"),
            },
            steps: [{ id: "files" }],
          }),
        ).pipe(
          Effect.provide(
            Layer.mergeAll(
              Layer.succeed(PathsService, paths),
              layerAt(paths.roots),
              eventLayer,
              PrivateFileAccessService.layer,
            ),
          ),
        );

        const original = yield* readJournal;
        for (const flags of [["--dry-run"], ["--yes"]]) {
          const result = yield* run(destination, ...flags);
          expect(result.exitCode, result.stdout).toBe(1);
          expect(JSON.parse(result.stdout).error).toMatchObject({
            _tag: "TemplateRunStateError",
            destination,
            remediation: "Preserve the project and its journal, or choose another empty destination.",
          });
          expect(yield* readJournal).toBe(original);
        }

        const created = yield* run(clean, "--yes", "--answer", "title=Welcome");
        expect(created.exitCode, created.stdout).toBe(0);
        expect(JSON.parse(created.stdout).result).toMatchObject({ status: "created" });
        expect(yield* Effect.promise(() => readFile(join(clean, "README.md"), "utf8"))).toBe("# Welcome\n");

        const described = yield* run(destination, "--describe");
        expect(described.exitCode, described.stdout).toBe(0);
        const description = JSON.parse(described.stdout).result;
        expect(description).toMatchObject({
          status: "described",
          questions: [{ name: "title", type: "text" }],
        });
        expect(yield* readJournal).toBe(original);

        const envelope = JSON.parse(original);
        const payload = "synthetic private journal payload";
        for (const [data, reason] of [
          [{ ...envelope, data: payload }, "decode"],
          [{ ...envelope, version: envelope.version + 1, data: payload }, "newer-version"],
        ] as const) {
          const unexpected = JSON.stringify(data);
          yield* Effect.promise(() => writeFile(journal, unexpected));
          const refused = yield* run(destination, "--dry-run");
          expect(refused.exitCode, refused.stdout).toBe(1);
          expect(JSON.parse(refused.stdout).error).toMatchObject({ _tag: "StateStoreError", reason });
          expect(refused.stdout + refused.stderr).not.toContain(payload);
          expect(yield* readJournal).toBe(unexpected);

          const stillDescribed = yield* run(destination, "--describe");
          expect(stillDescribed.exitCode, stillDescribed.stdout).toBe(0);
          expect(JSON.parse(stillDescribed.stdout).result).toEqual(description);
          expect(stillDescribed.stdout + stillDescribed.stderr).not.toContain(payload);
          expect(yield* readJournal).toBe(unexpected);
        }

        yield* expectMissing(destination, snapshot);
      }),
  },
  {
    id: "git-template-refusal-keeps-answers-private",
    reason: "A consent refusal never repeats answers, the answers file, or its path.",
    tags: ["cli", "template", "git"],
    layer: "scenario",
    timeout: 60_000,
    run: (context) =>
      Effect.gen(function* () {
        const root = yield* Effect.promise(() => realpath(context.testDir));
        const locator = yield* Effect.promise(() => createGitTemplate(root));
        const sentinels = ["file-sentinel-7f3c", "flag-sentinel-91ab", "path-sentinel-c42e"];
        const answersFile = `answers-${sentinels[2]}.json`;
        yield* Effect.promise(() =>
          writeFile(join(root, answersFile), JSON.stringify({ title: sentinels[0] })),
        );
        for (const format of [["--format=json"], []]) {
          const refused = yield* context.runCli([
            "lando",
            "create",
            locator,
            "site",
            "--answers",
            answersFile,
            "--answer",
            `title=${sentinels[1]}`,
            "--no-interactive",
            ...format,
          ]);
          expect(refused.exitCode, refused.stdout + refused.stderr).toBe(1);
          if (format.length > 0)
            expect(JSON.parse(refused.stdout).error).toMatchObject({
              _tag: "TemplateConsentRequiredError",
              reason: "consent-required",
            });
          for (const sentinel of sentinels) expect(refused.stdout + refused.stderr).not.toContain(sentinel);
        }
        yield* expectMissing(join(root, "site"));
      }),
  },
  {
    id: "git-template-saved-approval",
    reason:
      "Save, list, replay, scope-check, repair, fail-closed, MCP-refuse, and revoke Git template approval through the CLI.",
    tags: ["cli", "template", "git"],
    layer: "scenario",
    timeout: 180_000,
    run: (context) =>
      Effect.gen(function* () {
        const root = yield* Effect.promise(() => realpath(context.testDir));
        const repoUrl = yield* Effect.promise(() => createGitTemplate(root));
        const repo = join(root, "starter");
        const git = (...args: string[]) => {
          const result = Bun.spawnSync(["git", ...args], {
            cwd: repo,
            env: {
              PATH: process.env.PATH,
              HOME: root,
              GIT_CONFIG_NOSYSTEM: "1",
              GIT_CONFIG_GLOBAL: join(root, "gitconfig"),
              GIT_TERMINAL_PROMPT: "0",
              GIT_AUTHOR_NAME: "Fixture",
              GIT_AUTHOR_EMAIL: "fixture@example.test",
              GIT_COMMITTER_NAME: "Fixture",
              GIT_COMMITTER_EMAIL: "fixture@example.test",
            },
            timeout: 5_000,
          });
          expect(result.exitCode, result.stderr.toString()).toBe(0);
          return result.stdout.toString().trim();
        };
        const commit = git("rev-parse", "HEAD");
        const locator = `${repoUrl}@${commit}`;
        const invoke = (exit: number, args: readonly string[], env?: Readonly<Record<string, string>>) =>
          context.runCli(["lando", ...args, "--format=json"], env === undefined ? undefined : { env }).pipe(
            Effect.map(({ exitCode, stdout, stderr }) => {
              expect(exitCode, stdout + stderr).toBe(exit);
              return JSON.parse(stdout);
            }),
          );

        // One-time --yes creates files without saving a receipt.
        const oneTime = yield* invoke(0, ["create", locator, "one-time", "--answer", "title=Once", "--yes"]);
        expect(oneTime.result).toMatchObject({ status: "created", consent: "yes" });
        expect((yield* invoke(0, ["templates:trust"])).result.receipts).toEqual([]);

        // --trust saves a receipt for the exact source revision and its admitted raw files.
        const trusted = yield* invoke(0, [
          "create",
          locator,
          "saved-site",
          "--answer",
          "title=Saved",
          "--trust",
          "--no-interactive",
        ]);
        expect(trusted.result).toMatchObject({ status: "created", consent: "trust" });
        const listed = yield* invoke(0, ["templates:trust"]);
        expect(listed.result.receipts).toHaveLength(1);
        const [receipt] = listed.result.receipts;
        expect(receipt.id).toMatch(/^[a-f0-9]{64}$/u);
        expect(receipt.runnableDigest).toMatch(/^[a-f0-9]{64}$/u);
        expect(receipt).toEqual({
          id: receipt.id,
          kind: "files-only-source",
          provenance: "git",
          locator: repoUrl,
          revision: commit,
          runnableDigest: receipt.runnableDigest,
          sourceFilesDigest: receipt.sourceFilesDigest,
          mode: "new",
        });
        expect(receipt.sourceFilesDigest).toBe(
          sha256Hex(
            canonicalJson([
              "lando-template-source-files",
              1,
              [
                {
                  path: "README.md",
                  action: "render",
                  digest: sha256Hex(gitTemplateSource),
                },
              ],
            ]),
          ),
        );

        // Human output prints the receipt ID, source, and destination-independent scope.
        const humanList = yield* context.runCli(["lando", "templates:trust"]);
        expect(humanList.exitCode, humanList.stderr).toBe(0);
        expect(humanList.stdout).toContain(receipt.id);
        expect(humanList.stdout).toContain(`${repoUrl}@${commit}`);
        expect(humanList.stdout).toContain("new projects, any destination");
        expect(humanList.stdout).not.toContain(join(root, "saved-site"));

        // Invalid --revoke inputs and conflicting --revoke/--revoke-all fail validation without touching receipts.
        expect((yield* invoke(2, ["templates:trust", "--revoke", ""])).error._tag).toBe(
          "MalformedCliFlagValueError",
        );
        expect((yield* invoke(2, ["templates:trust", "--revoke", "not-a-digest"])).error._tag).toBe(
          "CommandInputValidationError",
        );
        expect((yield* invoke(2, ["templates:trust", "--revoke", receipt.id.slice(0, 7)])).error._tag).toBe(
          "CommandInputValidationError",
        );
        expect(
          (yield* invoke(2, ["templates:trust", "--revoke", receipt.id, "--revoke-all"])).error._tag,
        ).toBe("CommandInputValidationError");
        expect((yield* invoke(0, ["templates:trust"])).result.receipts).toEqual([receipt]);

        // MCP refuses explicit --allow for meta:templates:trust and keeps apps:create, describe, and trust out of the default catalog.
        const mcpRefused = yield* invoke(1, ["mcp", "--list", "--allow", "meta:templates:trust"]);
        expect(mcpRefused.error._tag).toBe("McpToolInputError");
        yield* Effect.promise(() => rm(join(root, "saved-site"), { recursive: true }));
        const decodeFrame = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.JsonObject));
        const mcp = yield* context.startCli("lando mcp", { stdin: "pipe" });
        const send = (frame: Schema.JsonObject) =>
          mcp.write(`${JSON.stringify({ jsonrpc: "2.0", ...frame })}\n`);
        const receive = (id: number) =>
          mcp
            .stdoutLine((line) => decodeFrame(line).id === id, { timeoutMs: 60_000 })
            .pipe(Effect.map(decodeFrame));
        yield* send({
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: "2025-06-18",
            capabilities: {},
            clientInfo: { name: "guide", version: "1" },
          },
        });
        expect((yield* receive(1)).result).toBeDefined();
        yield* send({ method: "notifications/initialized" });
        yield* send({ id: 2, method: "tools/list", params: {} });
        const discovery = yield* receive(2);
        const toolNames = Schema.decodeUnknownSync(
          Schema.Struct({
            result: Schema.Struct({ tools: Schema.Array(Schema.Struct({ name: Schema.String })) }),
          }),
        )(discovery).result.tools.map(({ name }) => name);
        expect(toolNames).toContain("meta:templates:list");
        expect(toolNames).toContain("meta:templates:validate");
        expect(toolNames).not.toContain("meta:templates:describe");
        expect(toolNames).not.toContain("apps:create");
        expect(toolNames).not.toContain("meta:templates:trust");
        let nextId = 3;
        for (const trust of [false, true]) {
          yield* send({
            id: nextId,
            method: "tools/call",
            params: {
              name: "apps:create",
              arguments: { args: { template: locator, destination: "saved-site" }, flags: { trust } },
            },
          });
          const refused = yield* receive(nextId++);
          expect(
            refused.error ?? (refused.result as { isError?: boolean } | undefined)?.isError,
          ).toBeTruthy();
          expect(JSON.stringify(refused)).not.toContain(receipt.id);
          expect(JSON.stringify(refused)).not.toContain(receipt.runnableDigest);
        }
        yield* send({
          id: nextId,
          method: "tools/call",
          params: { name: "meta:templates:trust", arguments: { flags: { revoke: receipt.id } } },
        });
        const revokeDenied = yield* receive(nextId);
        expect(
          revokeDenied.error ?? (revokeDenied.result as { isError?: boolean } | undefined)?.isError,
        ).toBeTruthy();
        for (const message of [discovery, revokeDenied]) {
          expect(JSON.stringify(message)).not.toContain(receipt.id);
          expect(JSON.stringify(message)).not.toContain(receipt.runnableDigest);
        }
        yield* mcp.closeInput;
        expect((yield* mcp.result).exitCode).toBe(0);
        yield* expectMissing(join(root, "saved-site"));
        expect((yield* invoke(0, ["templates:trust"])).result.receipts).toEqual([receipt]);

        // An occupied destination refuses publication and retains the saved approval for clean retry.
        yield* Effect.promise(async () => {
          await mkdir(join(root, "saved-site"));
          await writeFile(join(root, "saved-site", "keep.txt"), "existing");
        });
        const occupied = yield* invoke(1, [
          "create",
          locator,
          "saved-site",
          "--answer",
          "title=Saved",
          "--no-interactive",
        ]);
        expect(occupied.error._tag).toBe("TemplateTargetError");
        expect((yield* invoke(0, ["templates:trust"])).result.receipts).toEqual([receipt]);

        // Exact retry after clearing the destination reuses saved approval without --yes or --trust.
        yield* Effect.promise(() => rm(join(root, "saved-site"), { recursive: true }));
        const replayed = yield* invoke(0, [
          "create",
          locator,
          "saved-site",
          "--answer",
          "title=Saved",
          "--no-interactive",
        ]);
        expect(replayed.result).toMatchObject({ status: "created", consent: "stored" });
        expect(yield* Effect.promise(() => readFile(join(root, "saved-site", "README.md"), "utf8"))).toBe(
          "# Saved\n",
        );

        // Explicit --yes stays one-time even when an exact receipt already exists.
        yield* Effect.promise(() => rm(join(root, "saved-site"), { recursive: true }));
        const yesWithReceipt = yield* invoke(0, [
          "create",
          locator,
          "saved-site",
          "--answer",
          "title=Saved",
          "--yes",
        ]);
        expect(yesWithReceipt.result).toMatchObject({ status: "created", consent: "yes" });

        // Saved source trust covers any new destination and changed answers.
        yield* Effect.promise(() => rm(join(root, "saved-site"), { recursive: true }));
        const otherDest = yield* invoke(0, [
          "create",
          locator,
          "other-site",
          "--answer",
          "title=Changed",
          "--no-interactive",
        ]);
        expect(otherDest.result).toMatchObject({ status: "created", consent: "stored" });
        expect(yield* Effect.promise(() => readFile(join(root, "other-site", "README.md"), "utf8"))).toBe(
          "# Changed\n",
        );

        // A different source revision is refused.
        git("commit", "--allow-empty", "-qm", "Second revision");
        const nextCommit = git("rev-parse", "HEAD");
        const otherRevision = yield* invoke(1, [
          "create",
          `${repoUrl}@${nextCommit}`,
          "revision-site",
          "--answer",
          "title=Saved",
          "--no-interactive",
        ]);
        expect(otherRevision.error).toMatchObject({
          _tag: "TemplateConsentRequiredError",
          reason: "consent-required",
        });
        yield* expectMissing(join(root, "revision-site"));

        // Revoking by unique hex prefix removes the receipt and blocks replay.
        const prefix = receipt.id.slice(0, 12);
        const revoked = yield* invoke(0, ["templates:trust", "--revoke", prefix]);
        expect(revoked.result).toEqual({ receipts: [], revoked: true, revokedId: receipt.id });
        const revokedAgain = yield* invoke(0, ["templates:trust", "--revoke", receipt.id]);
        expect(revokedAgain.result).toEqual({ receipts: [], revoked: false });
        const afterRevoke = yield* invoke(1, [
          "create",
          locator,
          "saved-site",
          "--answer",
          "title=Saved",
          "--no-interactive",
        ]);
        expect(afterRevoke.error).toMatchObject({
          _tag: "TemplateConsentRequiredError",
          reason: "consent-required",
        });

        // Bulk --revoke-all clears multiple saved approvals and is idempotent when empty.
        yield* invoke(0, [
          "create",
          locator,
          "bulk-one",
          "--answer",
          "title=One",
          "--trust",
          "--no-interactive",
        ]);
        git("commit", "--allow-empty", "-qm", "Bulk revision");
        const bulkCommit = git("rev-parse", "HEAD");
        yield* invoke(0, [
          "create",
          `${repoUrl}@${bulkCommit}`,
          "bulk-two",
          "--answer",
          "title=Two",
          "--trust",
          "--no-interactive",
        ]);
        expect((yield* invoke(0, ["templates:trust"])).result.receipts).toHaveLength(2);
        expect((yield* invoke(0, ["templates:trust", "--revoke-all"])).result).toEqual({
          receipts: [],
          revoked: true,
          revokedCount: 2,
        });
        expect((yield* invoke(0, ["templates:trust", "--revoke-all"])).result).toEqual({
          receipts: [],
          revoked: false,
          revokedCount: 0,
        });

        // Dedicated conf root verifies drifted source digest refusal/repair and fail-closed store errors vs --yes.
        const confRoot = join(root, "conf-isolated");
        const isolated = { LANDO_USER_CONF_ROOT: confRoot };
        const receiptFile = join(confRoot, "template-consents.json");
        yield* invoke(
          0,
          ["create", locator, "isolated-site", "--answer", "title=Saved", "--trust", "--no-interactive"],
          isolated,
        );
        const savedText = yield* Effect.promise(() => readFile(receiptFile, "utf8"));
        const savedEnvelope = JSON.parse(savedText);
        const drifted = structuredClone(savedEnvelope);
        drifted.data[0].sourceFilesDigest = "0".repeat(64);
        yield* Effect.promise(async () => {
          await rm(join(root, "isolated-site"), { recursive: true });
          await writeFile(receiptFile, JSON.stringify(drifted));
        });
        const mismatched = yield* invoke(
          1,
          ["create", locator, "isolated-site", "--answer", "title=Saved", "--no-interactive"],
          isolated,
        );
        expect(mismatched.error).toMatchObject({
          _tag: "TemplateConsentRequiredError",
          reason: "consent-required",
        });
        yield* expectMissing(join(root, "isolated-site"));
        const repaired = yield* invoke(
          0,
          ["create", locator, "isolated-site", "--answer", "title=Saved", "--trust", "--no-interactive"],
          isolated,
        );
        expect(repaired.result.consent).toBe("trust");
        expect((yield* invoke(0, ["templates:trust"], isolated)).result.receipts).toEqual(savedEnvelope.data);

        // Ambiguous prefix revocation fails validation and leaves both receipts intact.
        const ambiguous = structuredClone(savedEnvelope);
        ambiguous.data = [
          { ...savedEnvelope.data[0], id: `deadbeef${"1".repeat(56)}` },
          { ...savedEnvelope.data[0], id: `deadbeef${"2".repeat(56)}` },
        ];
        yield* Effect.promise(() => writeFile(receiptFile, JSON.stringify(ambiguous)));
        const ambiguousRevoke = yield* invoke(2, ["templates:trust", "--revoke", "deadbeef"], isolated);
        expect(ambiguousRevoke.error).toMatchObject({
          _tag: "CommandInputValidationError",
          field: "revoke",
          reason: "ambiguous",
        });
        expect((yield* invoke(0, ["templates:trust"], isolated)).result.receipts).toHaveLength(2);
        yield* Effect.promise(() => writeFile(receiptFile, savedText));

        yield* Effect.promise(() => rm(join(root, "isolated-site"), { recursive: true }));
        expect(
          (yield* invoke(
            0,
            ["create", locator, "isolated-site", "--answer", "title=Saved", "--no-interactive"],
            isolated,
          )).result.consent,
        ).toBe("stored");

        for (const [corrupt, reason] of [
          [{ ...savedEnvelope, data: "corrupt" }, "decode"],
          [{ ...savedEnvelope, version: savedEnvelope.version + 1 }, "newer-version"],
        ] as const) {
          const text = JSON.stringify(corrupt);
          yield* Effect.promise(async () => {
            await rm(join(root, "isolated-site"), { recursive: true });
            await writeFile(receiptFile, text);
          });
          const failed = yield* invoke(
            1,
            ["create", locator, "isolated-site", "--answer", "title=Saved", "--no-interactive"],
            isolated,
          );
          expect(failed.error).toMatchObject({ _tag: "StateStoreError", reason });
          yield* expectMissing(join(root, "isolated-site"));
          expect(yield* Effect.promise(() => readFile(receiptFile, "utf8"))).toBe(text);

          // One-time --yes succeeds without touching the unreadable receipt store.
          const oneTimeBypass = yield* invoke(
            0,
            ["create", locator, "isolated-site", "--answer", "title=Saved", "--yes"],
            isolated,
          );
          expect(oneTimeBypass.result.consent).toBe("yes");
          expect(yield* Effect.promise(() => readFile(receiptFile, "utf8"))).toBe(text);
        }

        // A v1 receipt file is discarded without modifying it, and the next grant rewrites v2.
        const legacy = JSON.stringify({ ...savedEnvelope, version: 1 });
        yield* Effect.promise(() => writeFile(receiptFile, legacy));
        expect((yield* invoke(0, ["templates:trust"], isolated)).result.receipts).toEqual([]);
        expect((yield* invoke(0, ["templates:trust", "--revoke-all"], isolated)).result).toEqual({
          receipts: [],
          revoked: false,
          revokedCount: 0,
        });
        yield* Effect.promise(() => rm(join(root, "isolated-site"), { recursive: true }));
        const legacyRefused = yield* invoke(
          1,
          ["create", locator, "isolated-site", "--answer", "title=Saved", "--no-interactive"],
          isolated,
        );
        expect(legacyRefused.error).toMatchObject({
          _tag: "TemplateConsentRequiredError",
          reason: "consent-required",
        });
        expect(yield* Effect.promise(() => readFile(receiptFile, "utf8"))).toBe(legacy);
        const legacyTrusted = yield* invoke(
          0,
          ["create", locator, "isolated-site", "--answer", "title=Saved", "--trust", "--no-interactive"],
          isolated,
        );
        expect(legacyTrusted.result.consent).toBe("trust");
        expect(JSON.parse(yield* Effect.promise(() => readFile(receiptFile, "utf8"))).version).toBe(2);
      }),
  },
  {
    id: "git-template-plan-approval",
    reason:
      "Apply a reviewed Git template plan with --approve, prove the digest survives machine and human output, and refuse stale, conflicting, and receipt-backed runs.",
    tags: ["cli", "template", "git"],
    layer: "scenario",
    timeout: 180_000,
    run: (context) =>
      Effect.gen(function* () {
        const root = yield* Effect.promise(() => realpath(context.testDir));
        const repoUrl = yield* Effect.promise(() => createGitTemplate(root));
        const repo = join(root, "starter");
        const git = (...args: string[]) => {
          const result = Bun.spawnSync(["git", ...args], {
            cwd: repo,
            env: {
              PATH: process.env.PATH,
              HOME: root,
              GIT_CONFIG_NOSYSTEM: "1",
              GIT_CONFIG_GLOBAL: join(root, "gitconfig"),
              GIT_TERMINAL_PROMPT: "0",
              GIT_AUTHOR_NAME: "Fixture",
              GIT_AUTHOR_EMAIL: "fixture@example.test",
              GIT_COMMITTER_NAME: "Fixture",
              GIT_COMMITTER_EMAIL: "fixture@example.test",
            },
            timeout: 5_000,
          });
          expect(result.exitCode, result.stderr.toString()).toBe(0);
          return result.stdout.toString().trim();
        };
        const locator = `${repoUrl}@main`;
        const confRoot = join(root, "conf");
        const isolated = { LANDO_USER_CONF_ROOT: confRoot };
        const receiptFile = join(confRoot, "template-consents.json");
        const run = (args: readonly string[], env?: Readonly<Record<string, string>>) =>
          context.runCli(["lando", ...args], env === undefined ? undefined : { env });
        const invoke = (exit: number, args: readonly string[], env?: Readonly<Record<string, string>>) =>
          run([...args, "--format=json"], env).pipe(
            Effect.map(({ exitCode, stdout, stderr }) => {
              expect(exitCode, stdout + stderr).toBe(exit);
              return { body: JSON.parse(stdout), stdout };
            }),
          );

        // A Git dry-run reports a plan digest in JSON and YAML that is not redacted.
        const preview = yield* invoke(
          0,
          ["create", locator, "plan-a", "--answer", "title=Welcome", "--dry-run"],
          isolated,
        );
        expect(preview.body.result).toMatchObject({
          status: "planned",
          approval: { requirement: "consent", trustReasons: [], items: [{ kind: "files" }] },
        });
        const digest = preview.body.result.approval.planDigest;
        expect(digest).toMatch(/^v1:[a-f0-9]{64}$/u);
        expect(preview.stdout).not.toContain("[redacted]");
        const yaml = yield* run(
          ["create", locator, "plan-a", "--answer", "title=Welcome", "--dry-run", "--format=yaml"],
          isolated,
        );
        expect(yaml.exitCode, yaml.stdout + yaml.stderr).toBe(0);
        expect(yaml.stdout).toContain(`planDigest: ${digest}`);
        expect(yaml.stdout).not.toContain("[redacted]");

        // The exact digest applies the plan without saving a receipt.
        const applied = yield* invoke(
          0,
          ["create", locator, "plan-a", "--answer", "title=Welcome", "--approve", digest],
          isolated,
        );
        expect(applied.body.result).toMatchObject({ status: "created", consent: "approved" });
        expect(yield* Effect.promise(() => readFile(join(root, "plan-a", "README.md"), "utf8"))).toBe(
          "# Welcome\n",
        );
        expect((yield* invoke(0, ["templates:trust"], isolated)).body.result.receipts).toEqual([]);
        yield* expectMissing(receiptFile);

        // A local template issues no plan digest; an approve question name has no own flag.
        yield* Effect.promise(async () => {
          await mkdir(join(root, "local", "files"), { recursive: true });
          await writeFile(
            join(root, "local", "template.yml"),
            [
              "id: local",
              "title: Local",
              "description: Local template",
              "version: 1.0.0",
              "questions:",
              "  - name: approve",
              "    type: text",
              "    message: Approve label",
              "    default: yes",
              "  - name: other",
              "    type: text",
              "    message: Other label",
              "    flag: approve",
              "    default: other",
              "",
            ].join("\n"),
          );
          await writeFile(
            join(root, "local", "files", "README.md.tmpl"),
            "{{ answers.approve }} {{ answers.other }}\n",
          );
        });
        const localDescribe = yield* invoke(0, ["templates:describe", "./local"], isolated);
        expect(localDescribe.body.result.questions).toHaveLength(2);
        for (const question of localDescribe.body.result.questions)
          expect(question).not.toHaveProperty("flag");
        const localPreview = yield* invoke(
          0,
          [
            "create",
            "./local",
            "local-site",
            "--answer",
            "approve=Yes",
            "--answer",
            "other=Other",
            "--dry-run",
          ],
          isolated,
        );
        expect(localPreview.body.result.approval).toEqual({
          requirement: "exempt",
          trustReasons: [],
          items: [],
        });
        expect(localPreview.body.result.approval).not.toHaveProperty("planDigest");
        const localApprove = yield* invoke(
          1,
          [
            "create",
            "./local",
            "local-approved",
            "--answer",
            "approve=Yes",
            "--answer",
            "other=Other",
            "--approve",
            `v1:${"0".repeat(64)}`,
          ],
          isolated,
        );
        expect(localApprove.body.error).toMatchObject({
          _tag: "TemplateConsentRequiredError",
          reason: "approve-not-needed",
        });
        yield* expectMissing(join(root, "local-approved"));

        // Malformed digests and conflicting flags fail input validation before acquisition.
        const malformed = yield* invoke(
          2,
          ["create", locator, "bad-digest", "--approve", "not-a-digest"],
          isolated,
        );
        expect(malformed.body.error).toMatchObject({
          _tag: "CommandInputValidationError",
          field: "approve",
          reason: "invalid",
        });
        for (const flags of [
          ["--trust"],
          ["--describe"],
          ["--dry-run"],
          ["--inspect-checkpoint"],
          ["--capture-export-checkpoint"],
          ["--checkpoint-for-export"],
          ["--export-checkpoint", "copy"],
          ["--approve-export-file", "README.md"],
          ["--approve-export-empty-directory", "empty"],
        ]) {
          const conflict = yield* invoke(
            2,
            ["create", locator, "conflict", ...flags, "--approve", `v1:${"0".repeat(64)}`],
            isolated,
          );
          expect(conflict.body.error).toMatchObject({
            _tag: "CommandInputValidationError",
            field: "approve",
            reason: "conflict",
          });
        }
        yield* expectMissing(join(root, "conflict"));
        expect(
          (yield* invoke(
            1,
            ["create", locator, "add-dest", "--add", "--approve", `v1:${"0".repeat(64)}`],
            isolated,
          )).body.error,
        ).toMatchObject({ _tag: "TemplateTargetError" });

        // Save a receipt so later mismatches prove the store stays byte-identical.
        const trusted = yield* invoke(
          0,
          ["create", locator, "trusted-site", "--answer", "title=Trusted", "--trust", "--no-interactive"],
          isolated,
        );
        expect(trusted.body.result).toMatchObject({ status: "created", consent: "trust" });
        const receiptBytes = yield* Effect.promise(() => readFile(receiptFile, "utf8"));

        // A changed answer or destination fails plan-changed without touching the destination or receipts.
        const answerPreview = yield* invoke(
          0,
          ["create", locator, "answer-dest", "--answer", "title=One", "--dry-run"],
          isolated,
        );
        const answerDigest = answerPreview.body.result.approval.planDigest;
        const changedAnswer = yield* invoke(
          1,
          ["create", locator, "answer-dest", "--answer", "title=Two", "--approve", answerDigest],
          isolated,
        );
        expect(changedAnswer.body.error).toMatchObject({
          _tag: "TemplateConsentRequiredError",
          reason: "plan-changed",
          trustReasons: [],
        });
        expect(JSON.stringify(changedAnswer.body.error)).not.toContain(answerDigest);
        yield* expectMissing(join(root, "answer-dest"));
        expect(yield* Effect.promise(() => readFile(receiptFile, "utf8"))).toBe(receiptBytes);
        const destinationPreview = yield* invoke(
          0,
          ["create", locator, "destination-one", "--answer", "title=Destination", "--dry-run"],
          isolated,
        );
        const destinationDigest = destinationPreview.body.result.approval.planDigest;
        const changedDestination = yield* invoke(
          1,
          [
            "create",
            locator,
            "destination-two",
            "--answer",
            "title=Destination",
            "--approve",
            destinationDigest,
          ],
          isolated,
        );
        expect(changedDestination.body.error).toMatchObject({
          _tag: "TemplateConsentRequiredError",
          reason: "plan-changed",
          trustReasons: [],
        });
        yield* expectMissing(join(root, "destination-two"));
        expect(yield* Effect.promise(() => readFile(receiptFile, "utf8"))).toBe(receiptBytes);

        // A moved branch ref fails plan-changed with or without --yes, even with a saved receipt.
        const movedPreview = yield* invoke(
          0,
          ["create", locator, "moved-dest", "--answer", "title=Welcome", "--dry-run"],
          isolated,
        );
        const movedDigest = movedPreview.body.result.approval.planDigest;
        git("commit", "--allow-empty", "-qm", "Move branch");
        const currentPreview = yield* invoke(
          0,
          ["create", locator, "current-dest", "--answer", "title=Welcome", "--dry-run"],
          isolated,
        );
        const currentDigest = currentPreview.body.result.approval.planDigest;
        expect(currentDigest).not.toBe(movedDigest);
        for (const extra of [[], ["--yes"]]) {
          const stale = yield* invoke(
            1,
            [
              "create",
              locator,
              "moved-dest",
              "--answer",
              "title=Welcome",
              "--approve",
              movedDigest,
              ...extra,
            ],
            isolated,
          );
          expect(stale.body.error).toMatchObject({
            _tag: "TemplateConsentRequiredError",
            reason: "plan-changed",
            trustReasons: [],
          });
          expect(JSON.stringify(stale.body.error)).not.toContain(movedDigest);
          expect(JSON.stringify(stale.body.error)).not.toContain(currentDigest);
          yield* expectMissing(join(root, "moved-dest"));
          expect(yield* Effect.promise(() => readFile(receiptFile, "utf8"))).toBe(receiptBytes);
        }

        // An unreadable receipt store blocks a normal run but not an exact approved plan.
        const savedEnvelope = JSON.parse(receiptBytes);
        const corruptText = JSON.stringify({ ...savedEnvelope, data: "corrupt" });
        yield* Effect.promise(() => writeFile(receiptFile, corruptText));
        const unreadable = yield* invoke(
          1,
          ["create", locator, "store-check", "--answer", "title=Saved", "--no-interactive"],
          isolated,
        );
        expect(unreadable.body.error).toMatchObject({ _tag: "StateStoreError", reason: "decode" });
        yield* expectMissing(join(root, "store-check"));
        const recoverPreview = yield* invoke(
          0,
          ["create", locator, "unreadable-dest", "--answer", "title=Recovered", "--dry-run"],
          isolated,
        );
        const recoverDigest = recoverPreview.body.result.approval.planDigest;
        const recovered = yield* invoke(
          0,
          ["create", locator, "unreadable-dest", "--answer", "title=Recovered", "--approve", recoverDigest],
          isolated,
        );
        expect(recovered.body.result).toMatchObject({ status: "created", consent: "approved" });
        expect(
          yield* Effect.promise(() => readFile(join(root, "unreadable-dest", "README.md"), "utf8")),
        ).toBe("# Recovered\n");
        expect(yield* Effect.promise(() => readFile(receiptFile, "utf8"))).toBe(corruptText);
      }),
  },
  {
    tags: ["cli", "template", "git"],
    layer: "scenario",
    platforms: ["linux", "darwin"],
    id: "git-template-terminal-choices",
    reason: "Exercise Cancel, Approve once, and Approve and trust through the terminal select.",
    timeout: 60_000,
    run: (context) =>
      Effect.gen(function* () {
        const root = yield* Effect.promise(() => realpath(context.testDir));
        const locator = yield* Effect.promise(() => createGitTemplate(root));
        const env = {
          ...process.env,
          TERM: "xterm",
          LANDO_NO_OPENTUI_PROMPTS: "1",
          LANDO_PROVIDER: "no-such-provider",
          LANDO_USER_CONF_ROOT: join(root, "conf"),
          LANDO_USER_DATA_ROOT: join(root, "data"),
          LANDO_USER_CACHE_ROOT: join(root, "cache"),
          LANDO_SYSTEM_PLUGIN_ROOT: join(root, "sys"),
        };
        const cancelled = yield* createGitConsentInTerminal({
          cwd: root,
          env,
          locator,
          destination: "terminal-cancel",
          choice: "1",
        });
        expect(cancelled.exit, cancelled.text).toBe(1);
        expect(cancelled.text).toContain("Template approval");
        expect(cancelled.text).toContain("Template");
        expect(cancelled.text).toContain("Source");
        expect(cancelled.text).toContain("Destination");
        expect(cancelled.text).toContain("Files (1)");
        expect(cancelled.text).toContain("README.md (rendered)");
        const normalized = cancelled.text.replaceAll("\r\n", "\n");
        expect(normalized).toContain(
          "Approve writing these template files?\n  1) Cancel\n  2) Approve once\n  3) Approve and trust this revision",
        );
        expect(normalized).not.toContain("Approve writing these template files?\n  README.md");
        expect(cancelled.text).toMatch(/^code: TemplateConsentRequiredError\r?$/mu);
        expect(cancelled.text).toMatch(/^reason: declined\r?$/mu);
        yield* expectMissing(join(root, "terminal-cancel"));

        const once = yield* createGitConsentInTerminal({
          cwd: root,
          env,
          locator,
          destination: "terminal-once",
          choice: "2",
        });
        expect(once.exit, once.text).toBe(0);
        expect(once.text).toContain("Consent: review");
        expect(yield* Effect.promise(() => readFile(join(root, "terminal-once", "README.md"), "utf8"))).toBe(
          "# Welcome\n",
        );
        const noReceipts = yield* context.runCli(["lando", "templates:trust", "--format=json"], { env });
        expect(JSON.parse(noReceipts.stdout).result.receipts).toEqual([]);

        const trust = yield* createGitConsentInTerminal({
          cwd: root,
          env,
          locator,
          destination: "terminal-trust",
          choice: "3",
        });
        expect(trust.exit, trust.text).toBe(0);
        expect(trust.text).toContain("Consent: trust");
        const listed = yield* context.runCli(["lando", "templates:trust", "--format=json"], { env });
        expect(JSON.parse(listed.stdout).result.receipts).toHaveLength(1);

        const stored = yield* context.runCli(
          [
            "lando",
            "create",
            locator,
            "terminal-stored",
            "--answer",
            "title=Changed",
            "--no-interactive",
            "--format=json",
          ],
          { env },
        );
        expect(JSON.parse(stored.stdout).result.consent).toBe("stored");
        expect(
          yield* Effect.promise(() => readFile(join(root, "terminal-stored", "README.md"), "utf8")),
        ).toBe("# Changed\n");
      }),
  },
  {
    id: "mcp-template-tools",
    reason:
      "Preview and apply bundled templates over MCP with explicit allowances, bounded destinations, and no CLI-only inputs.",
    tags: ["cli", "template", "mcp"],
    layer: "scenario",
    timeout: 120_000,
    run: (context) =>
      Effect.gen(function* () {
        const decodeFrame = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.JsonObject));
        const decodeTools = Schema.decodeUnknownSync(
          Schema.Struct({
            result: Schema.Struct({
              tools: Schema.Array(Schema.Struct({ name: Schema.String, inputSchema: Schema.JsonObject })),
            }),
          }),
        );
        const open = (flags: readonly string[]) =>
          context.startCli(["lando", "mcp", ...flags], { stdin: "pipe" });
        const send = (child: ScenarioCliProcess, frame: Schema.JsonObject) =>
          child.write(`${JSON.stringify({ jsonrpc: "2.0", ...frame })}\n`);
        const receive = (child: ScenarioCliProcess, id: number) =>
          child
            .stdoutLine((line) => decodeFrame(line).id === id, { timeoutMs: 60_000 })
            .pipe(Effect.map(decodeFrame));
        const initialize = (child: ScenarioCliProcess) =>
          Effect.gen(function* () {
            yield* send(child, {
              id: 1,
              method: "initialize",
              params: {
                protocolVersion: "2025-06-18",
                capabilities: {},
                clientInfo: { name: "guide", version: "1" },
              },
            });
            expect((yield* receive(child, 1)).result).toBeDefined();
            yield* send(child, { method: "notifications/initialized" });
          });
        const call = (child: ScenarioCliProcess, id: number, name: string, args: Schema.JsonObject) =>
          Effect.gen(function* () {
            yield* send(child, { id, method: "tools/call", params: { name, arguments: args } });
            return yield* receive(child, id);
          });

        const defaults = yield* open([]);
        yield* initialize(defaults);
        yield* send(defaults, { id: 2, method: "tools/list", params: {} });
        const names = decodeTools(yield* receive(defaults, 2)).result.tools.map(({ name }) => name);
        expect(names).toContain("meta:templates:list");
        expect(names).toContain("meta:templates:validate");
        expect(names).not.toContain("meta:templates:describe");
        expect(names).not.toContain("apps:create");

        const preview = yield* call(defaults, 3, "meta:templates:validate", {
          args: { template: "hugo", destination: "hugo-site" },
        });
        const previewContent = Schema.decodeUnknownSync(
          Schema.Struct({ result: Schema.Struct({ structuredContent: Schema.JsonObject }) }),
        )(preview).result.structuredContent;
        const planned = Schema.decodeUnknownSync(
          Schema.Struct({
            ok: Schema.Literal(true),
            result: Schema.Struct({
              status: Schema.Literal("planned"),
              approval: Schema.Struct({
                requirement: Schema.Literal("exempt"),
                planDigest: Schema.optionalKey(Schema.String),
              }),
            }),
          }),
        )(previewContent);
        expect(planned.result.approval.planDigest).toBeUndefined();

        for (const [id, input, tag] of [
          [4, { args: { template: "hugo", destination: "../escape" } }, "TemplateTargetError"],
          [5, { args: { template: "./starter", destination: "local-site" } }, "TemplateSourceError"],
        ] as const) {
          const refused = yield* call(defaults, id, "meta:templates:validate", input);
          const content = Schema.decodeUnknownSync(
            Schema.Struct({
              result: Schema.Struct({ isError: Schema.Boolean, structuredContent: Schema.JsonObject }),
            }),
          )(refused).result;
          expect(content.isError).toBe(true);
          expect(content.structuredContent).toMatchObject({ ok: false, error: { _tag: tag } });
        }
        const rejectedInput = yield* call(defaults, 6, "meta:templates:validate", {
          args: { template: "hugo", destination: "hugo-site" },
          flags: { yes: true },
        });
        const rejectedContent = Schema.decodeUnknownSync(
          Schema.Struct({
            result: Schema.Struct({ structuredContent: Schema.JsonObject }),
          }),
        )(rejectedInput).result.structuredContent;
        expect(
          Schema.decodeUnknownSync(
            Schema.Struct({
              ok: Schema.Literal(false),
              error: Schema.Struct({
                _tag: Schema.Literal("McpToolInputError"),
                path: Schema.Literal("flags.yes"),
              }),
            }),
          )(rejectedContent),
        ).toMatchObject({ ok: false });
        yield* defaults.closeInput;
        expect((yield* defaults.result).exitCode).toBe(0);

        const allowed = yield* open(["--allow", "apps:create", "--allow", "meta:templates:describe"]);
        yield* initialize(allowed);
        yield* send(allowed, { id: 2, method: "tools/list", params: {} });
        const tools = decodeTools(yield* receive(allowed, 2)).result.tools;
        const apply = tools.find(({ name }) => name === "apps:create");
        expect(apply?.inputSchema).toMatchObject({
          properties: {
            flags: {
              properties: {
                answers: { type: "object" },
                approve: { type: "string" },
                name: { type: "string" },
              },
            },
          },
        });
        expect(apply?.inputSchema).not.toHaveProperty("properties.flags.properties.yes");
        expect(apply?.inputSchema).not.toHaveProperty("properties.flags.properties.trust");
        expect(apply?.inputSchema).not.toHaveProperty("properties.flags.properties.describe");
        expect(tools.map(({ name }) => name)).toContain("meta:templates:describe");

        const described = yield* call(allowed, 3, "meta:templates:describe", {
          args: { template: "hugo" },
        });
        const describedContent = Schema.decodeUnknownSync(
          Schema.Struct({ result: Schema.Struct({ structuredContent: Schema.JsonObject }) }),
        )(described).result.structuredContent;
        expect(
          Schema.decodeUnknownSync(
            Schema.Struct({
              ok: Schema.Literal(true),
              result: Schema.Struct({ status: Schema.Literal("described") }),
            }),
          )(describedContent),
        ).toMatchObject({ result: { status: "described" } });
        const bundledApply = yield* call(allowed, 4, "apps:create", {
          args: { template: "hugo", destination: "hugo-site" },
        });
        const bundledContent = Schema.decodeUnknownSync(
          Schema.Struct({ result: Schema.Struct({ structuredContent: Schema.JsonObject }) }),
        )(bundledApply).result.structuredContent;
        expect(
          Schema.decodeUnknownSync(
            Schema.Struct({
              ok: Schema.Literal(false),
              error: Schema.Struct({
                _tag: Schema.Literal("TemplateConsentRequiredError"),
                reason: Schema.Literal("caller-not-authorized"),
              }),
            }),
          )(bundledContent),
        ).toMatchObject({ ok: false });
        yield* allowed.closeInput;
        expect((yield* allowed.result).exitCode).toBe(0);
        yield* expectMissing(join(context.testDir, "hugo-site"), join(context.testDir, "local-site"));
      }),
  },
  {
    id: "local-policy-refusal",
    reason: "Prove local template host-code and host-exposure policy refusals stop before writing",
    tags: ["docs", "cli", "template"],
    layer: "scenario",
    run: (context) =>
      Effect.gen(function* () {
        const starter = join(context.testDir, "policy-starter");
        yield* Effect.promise(async () => {
          await mkdir(join(starter, "files"), { recursive: true });
          await writeFile(join(starter, "files", "README.md"), "# starter\n");
        });
        const metadata = [
          "id: policy-starter",
          "title: Policy starter",
          "description: Local template testing policy refusals",
          "version: 1.0.0",
        ].join("\n");

        // Host-code default in a Lando fragment fails preview and create with TemplatePolicyError.
        yield* Effect.promise(() =>
          writeFile(
            join(starter, "template.yml"),
            `${metadata}\nlando:\n  fragment:\n    toolingDefaults:\n      service: ":host"\n`,
          ),
        );
        for (const args of [
          ["lando", "create", "./policy-starter", "host-code-site", "--dry-run", "--format=json"],
          ["lando", "create", "./policy-starter", "host-code-site", "--format=json"],
        ] as const) {
          const refused = yield* context.runCli([...args]);
          expect(refused.exitCode, refused.stdout + refused.stderr).toBe(1);
          expect(JSON.parse(refused.stdout)).toMatchObject({
            ok: false,
            error: { _tag: "TemplatePolicyError" },
          });
        }
        yield* expectMissing(join(context.testDir, "host-code-site"));

        // Declarative host exposure fails preview and create with redacted exposure locations.
        yield* Effect.promise(() =>
          writeFile(
            join(starter, "template.yml"),
            `${metadata}\nlando:\n  fragment:\n    services:\n      api-sentinel:\n        type: node:lts\n        volumes:\n          - "/fixture-outside:/container-sentinel"\n`,
          ),
        );
        for (const args of [
          ["lando", "create", "./policy-starter", "exposure-site", "--dry-run", "--format=json"],
          ["lando", "create", "./policy-starter", "exposure-site", "--format=json"],
        ] as const) {
          const refused = yield* context.runCli([...args]);
          expect(refused.exitCode, refused.stdout + refused.stderr).toBe(1);
          expect(JSON.parse(refused.stdout)).toMatchObject({
            ok: false,
            error: {
              _tag: "TemplatePolicyError",
              hostExposures: ["bind-mount: services.<redacted>.volumes.0"],
            },
          });
          expect(refused.stdout).not.toContain("/fixture-outside");
          expect(refused.stdout).not.toContain("api-sentinel");
        }
        yield* expectMissing(join(context.testDir, "exposure-site"));
      }),
  },
  {
    id: "secret-file-private-and-ignored",
    reason: "Prove a secret file is owner-only and refused unless the template's own .gitignore ignores it",
    tags: ["docs", "cli", "template"],
    layer: "scenario",
    run: (context) =>
      Effect.gen(function* () {
        const files = join(context.testDir, "shop-starter", "files");
        yield* Effect.promise(async () => {
          await mkdir(files, { recursive: true });
          await writeFile(
            join(files, "..", "template.yml"),
            `id: shop-starter
title: Shop starter
description: Prepare a shop with a private payment key.
version: 1.0.0
questions:
  - name: api_key
    type: secret
    message: Stripe API key
rules:
  - match: .env.local.tmpl
    secret: true
`,
          );
          await writeFile(join(files, ".env.local.tmpl"), "STRIPE_KEY={{ answers.api_key }}\n");
          await writeFile(join(files, ".gitignore"), ".env.local\n");
          // A rule outside the template must not stand in for the template's own.
          await writeFile(join(context.testDir, ".gitignore"), ".env.local\n");
        });
        const create = (destination: string, ...flags: readonly string[]) =>
          context.runCli(
            [
              "lando",
              "create",
              "./shop-starter",
              destination,
              "--answer",
              "api_key=${secret:STRIPE_KEY}",
              ...flags,
            ],
            { env: { LANDO_SECRET_STRIPE_KEY: "sk_test_example-key" } },
          );

        const created = yield* create("shop");
        expect(created.exitCode, created.stdout + created.stderr).toBe(0);
        if (process.platform !== "win32") {
          const file = yield* Effect.promise(() => stat(join(context.testDir, "shop", ".env.local")));
          expect(file.mode & 0o777).toBe(0o600);
        }

        yield* Effect.promise(() => rm(join(files, ".gitignore")));
        for (const flags of [["--dry-run"], []] as const) {
          const refused = yield* create("unignored", ...flags);
          expect(refused.exitCode, refused.stdout).toBe(1);
          expect(refused.stderr).toContain("TemplatePolicyError");
          expect(refused.stderr).toContain(
            "Refused to write secret file .env.local because the template's .gitignore files do not ignore it.",
          );
        }
        yield* expectMissing(join(context.testDir, "unignored"));
      }),
  },
];
