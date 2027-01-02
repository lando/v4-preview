import { expect } from "bun:test";
import {
  chmod,
  cp,
  mkdir,
  readFile,
  readdir,
  realpath,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { join, resolve } from "node:path";
import type { ScenarioCliProcess, ScenarioContext } from "@lando/core/testing";
import { canonicalJson, sha256Hex } from "@lando/sdk/digest";
import { TemplateEvent } from "@lando/sdk/events";
import { makeMintingCertificateAuthority } from "@lando/sdk/test";
import { Effect, Redacted, Schema } from "effect";
import type { GuideCase } from "../../../scripts/guides/guide-case.ts";

const gitTemplateSource = "# {{ answers.title }}\n";

const runAddCaseCli = (context: ScenarioContext) =>
  Effect.fnUntraced(function* (expectedExit: number, args: readonly string[], cwd: string) {
    const run = yield* context.runCli(["--format=json", ...args], { cwd });
    expect(run.exitCode, `${run.stdout}\n${run.stderr}`).toBe(expectedExit);
    return JSON.parse(run.stdout);
  });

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
    LANDO_TLS_CA_CERTS: JSON.stringify([caPath]),
  };
  return { origin: server.url.origin, env };
});

const reviewedHugoTitle = "Reviewed Hugo site with a deliberately long title for narrow terminal displays";

/** Serve a mixed index with one Git template that shares a bundled name. */
const serveReviewedHugo = Effect.fnUntraced(function* (testDir: string) {
  const requests: string[] = [];
  const { origin, env } = yield* serveTrusted(testDir, async (request) => {
    const { pathname, origin } = new URL(request.url);
    requests.push(pathname);
    // Keep the selected source pending past the terminal notice threshold.
    if (pathname.startsWith("/reviewed.git/")) await Bun.sleep(1300);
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
        {
          name: "git-recipe",
          kind: "recipe",
          summary: "Recipe in a Git repository",
          locator: { kind: "git", url: `${origin}/recipe.git`, commit: "a".repeat(40) },
          runnableDigest: "c".repeat(64),
        },
        {
          name: "npm-template",
          kind: "template",
          summary: "Template in an npm package",
          locator: {
            kind: "npm",
            name: "@fixture/template",
            version: "1.0.0",
            integrity: { algorithm: "sha512", hex: "d".repeat(128) },
          },
          runnableDigest: "e".repeat(64),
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
    id: "reviewed-index-display-metadata",
    reason: "Keep reviewed names and titles when listing a fresh, cached or replaced index.",
    tags: ["cli", "template"],
    layer: "scenario",
    run: (context) =>
      Effect.gen(function* () {
        const requests = new Set<string>();
        let available = true;
        let name = "demo";
        const { origin, env } = yield* serveTrusted(context.testDir, (request) => {
          const url = new URL(request.url);
          requests.add(url.pathname);
          if (!available) return new Response("busy", { status: 503 });
          const metadata = name === "demo" ? { name: "other", summary: "Other title" } : undefined;
          return Response.json({
            schemaVersion: 1,
            entries: [
              {
                name,
                kind: "template",
                summary: `Reviewed ${name}`,
                metadata,
                locator: { kind: "git", url: `${url.origin}/example.git`, commit: "a".repeat(40) },
                runnableDigest: "b".repeat(64),
              },
            ],
          });
        });
        const args = ["templates", "--index-url", `${origin}/index.json`, "--format=json"];
        for (name of ["demo", "replacement"]) {
          for (available of [true, false]) {
            requests.clear();
            const { exitCode, stdout, stderr } = yield* context.runCli(args, { env });
            expect(exitCode, stdout + stderr).toBe(0);
            expect(requests).toEqual(new Set(["/index.json"]));
            const rows = JSON.parse(stdout).result.templates.filter(({ id }: { id: string }) =>
              id.startsWith("index:"),
            );
            expect(rows).toEqual([{ id: `index:${name}`, title: `Reviewed ${name}` }]);
          }
        }
      }),
  },
  {
    id: "reviewed-index-retry-after",
    reason:
      "Retry transient reviewed-index 429 responses within budget and fail fast with retryAfterMs above it.",
    tags: ["cli", "template"],
    layer: "scenario",
    run: (context) =>
      Effect.gen(function* () {
        const counts = new Map<string, number>();
        const { origin, env } = yield* serveTrusted(context.testDir, (request) => {
          const { pathname } = new URL(request.url);
          const count = (counts.get(pathname) ?? 0) + 1;
          counts.set(pathname, count);
          if (pathname === "/retry.json") {
            return count === 1
              ? new Response("rate limited", { status: 429, headers: { "retry-after": "1" } })
              : Response.json({ schemaVersion: 1, entries: [] });
          }
          return new Response("rate limited", { status: 429, headers: { "retry-after": "30" } });
        });

        const retried = yield* context.runCli(
          [
            "create",
            "index:missing-demo",
            "--index-url",
            `${origin}/retry.json`,
            "--describe",
            "--format=json",
          ],
          { env },
        );
        expect(retried.exitCode).toBe(1);
        expect(counts.get("/retry.json")).toBe(2);
        expect(JSON.parse(retried.stdout).error).toMatchObject({
          _tag: "TemplateSourceError",
          kind: "index-missing",
        });

        const overBudget = yield* context.runCli(
          [
            "create",
            "index:missing-demo",
            "--index-url",
            `${origin}/over-budget.json`,
            "--describe",
            "--format=json",
          ],
          { env },
        );
        expect(overBudget.exitCode).toBe(1);
        expect(counts.get("/over-budget.json")).toBe(1);
        expect(JSON.parse(overBudget.stdout).error).toMatchObject({
          _tag: "TemplateSourceError",
          kind: "index-unavailable",
          reason: "http-status",
          retryAfterMs: 30_000,
          remediation: expect.stringContaining("wait 30 seconds"),
        });
      }),
  },
  {
    tags: ["cli", "template"],
    layer: "scenario",
    platforms: ["linux", "darwin"],
    id: "index-template-beside-bundled-name",
    reason: "Pick a reviewed Git template beside a bundled name. #2511 tracks npm and recipe entries.",
    run: ({ testDir }) =>
      Effect.gen(function* () {
        const { env, requests } = yield* serveReviewedHugo(testDir);
        const terminal = { cwd: testDir, env };

        const list = yield* createInTerminal(terminal, [], ["templates", "--format=json"]);
        expect(list.exit, list.text).toBe(0);
        const { result, warnings } = JSON.parse(list.text);
        expect(result.templates).toContainEqual({ id: "hugo", title: "Hugo site", target: "new" });
        expect(result.templates.at(-1)).toEqual({ id: "index:hugo", title: reviewedHugoTitle });
        const ids = result.templates.map(({ id }: { id: string }) => id);
        expect(ids).not.toContain("index:git-recipe");
        expect(ids).not.toContain("index:npm-template");
        expect(warnings).toEqual([]);
        expect(new Set(requests)).toEqual(new Set(["/index.json"]));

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
        expect(picked.text.match(/Fetching reviewed template index:hugo/g)).toHaveLength(1);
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
        expect(result.templates).toContainEqual({ id: "hugo", title: "Hugo site", target: "new" });
        expect(warnings).toHaveLength(1);
        expect(warnings[0]).toMatchObject({
          code: "LANDO_TEMPLATE_INDEX_UNAVAILABLE",
          context: { kind: "index-unavailable", reason: "connection-refused" },
        });
        expect(warnings[0].message).toContain("the connection was refused");

        const { LANDO_TLS_CA_CERTS: _trusted, ...untrusted } = env;
        const human = yield* createInTerminal({ cwd: testDir, env: untrusted }, [], ["templates"]);
        expect(human.exit, human.text).toBe(0);
        expect(human.text.replaceAll(/\s+/gu, " ")).toContain(
          "Supply the issuer CA through tls.ca.certs or LANDO_TLS_CA_CERTS.",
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
            existed: false,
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
    id: "previews-run-checks",
    reason: "A failed check stops templates:validate and create --dry-run, as it stops the real run.",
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
        for (const [command, ...flags] of [
          ["templates:validate"],
          ["create", "--dry-run"],
          ["create"],
        ] as const) {
          const { error } = yield* invoke(1, command, "missing", "--yes", ...flags);
          expect(error).toMatchObject({
            _tag: "TemplateRequirementError",
            message: "Choose valid answers.",
          });
          yield* expectMissing(join(root, "missing"));
        }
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
    id: "reserved-app-names",
    reason: "A template refuses to write a Landofile whose app name Lando reserves.",
    tags: ["create"],
    layer: "scenario",
    run: (context) =>
      Effect.gen(function* () {
        const root = context.testDir;
        const starter = join(root, "starter");
        const folder = join(root, "scratch-shop-a1b2c3");
        yield* Effect.promise(async () => {
          await mkdir(starter);
          await mkdir(folder);
          await writeFile(
            join(starter, "template.yml"),
            "id: starter\ntitle: Starter\ndescription: Add a service\nversion: 1.0.0\ntarget: either\nlando:\n  fragment:\n    services:\n      web:\n        type: node:22\n",
          );
        });
        const run = runAddCaseCli(context);
        for (const [name, reason] of [
          ["Scratch-Old-Facade", "used by scratch apps"],
          ["global", "reserved for the global Lando app"],
        ] as const) {
          const refused = yield* run(1, ["create", starter, "site", "--name", name, "--yes"], root);
          expect(refused.error).toMatchObject({
            _tag: "AppIdReservedError",
            message: expect.stringContaining(reason),
            remediation: expect.stringContaining("--name"),
          });
        }
        yield* expectMissing(join(root, "site"));
        const added = yield* run(1, ["create", starter, "--add", "--yes"], folder);
        expect(added.error).toMatchObject({
          _tag: "AppIdReservedError",
          remediation: expect.stringContaining("Rename the project folder (such as shop-a1b2c3)"),
        });
        expect(yield* Effect.promise(() => readdir(folder))).toEqual([]);
        const allowed = yield* run(0, ["create", starter, "site", "--name", "old-facade", "--yes"], root);
        expect(allowed.ok).toBe(true);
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
        for (const flags of [["--trust"], ["--describe"], ["--dry-run"]]) {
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
  {
    id: "add-mode-secret-file",
    reason: "Cover adding a secret file to a project, repeating the run, and keeping an existing secret",
    tags: ["template", "add"],
    layer: "scenario",
    run: (context) =>
      Effect.gen(function* () {
        const root = join(context.testDir, "project");
        const files = join(context.testDir, "payments", "files");
        yield* Effect.promise(async () => {
          await mkdir(root);
          await mkdir(files, { recursive: true });
          await writeFile(join(root, ".lando.yml"), "name: secret-add\n");
          await writeFile(join(root, ".gitignore"), "node_modules/\n");
          await writeFile(
            join(files, "..", "template.yml"),
            `id: payments
title: Payments
description: Add a private payment key.
version: 1.0.0
target: either
questions:
  - name: api_key
    type: secret
    message: Stripe API key
rules:
  - match: .env.local.tmpl
    secret: true
merges:
  - path: .gitignore
    format: text
    block: .env.local
`,
          );
          await writeFile(join(files, ".env.local.tmpl"), "STRIPE_KEY={{ answers.api_key }}\n");
        });
        const add = Effect.fnUntraced(function* (exit: number, value: string, ...flags: readonly string[]) {
          const run = yield* context.runCli(
            [
              "--format=json",
              "create",
              "../payments",
              "--add",
              "--answer=api_key=${secret:STRIPE_KEY}",
              ...flags,
            ],
            { cwd: root, env: { LANDO_SECRET_STRIPE_KEY: value } },
          );
          expect(run.exitCode, `${run.stdout}\n${run.stderr}`).toBe(exit);
          expect(run.stdout + run.stderr).not.toContain("sk_test_");
          return JSON.parse(run.stdout);
        });
        const secretEntry = {
          path: ".env.local",
          action: "render",
          mode: "0600",
          replaced: false,
          existed: false,
          secret: true,
        };

        const preview = yield* add(0, "sk_test_first", "--dry-run");
        expect(preview.result.files).toContainEqual(secretEntry);
        yield* expectMissing(join(root, ".env.local"));

        const created = yield* add(0, "sk_test_first");
        expect(created.result.files).toContainEqual(secretEntry);
        const secret = join(root, ".env.local");
        expect(yield* Effect.promise(() => readFile(secret, "utf8"))).toBe("STRIPE_KEY=sk_test_first\n");
        if (process.platform !== "win32")
          expect((yield* Effect.promise(() => stat(secret))).mode & 0o777).toBe(0o600);
        const ignored = yield* Effect.promise(() => readFile(join(root, ".gitignore"), "utf8"));
        expect(ignored).toStartWith("node_modules/\n");
        expect(ignored).toContain("\n.env.local\n");

        const repeated = yield* add(0, "sk_test_first");
        expect(repeated.result.files).toEqual([]);
        expect(repeated.result.unchanged).toContain(".env.local");
        const repeatedPreview = yield* add(0, "sk_test_first", "--dry-run");
        expect(repeatedPreview.result.files).toEqual([]);
        expect(repeatedPreview.result.messages).toContainEqual(
          expect.stringContaining(".env.local already exists"),
        );

        const rotated = yield* add(1, "sk_test_second");
        expect(rotated.error).toMatchObject({ _tag: "TemplateConflictError", path: ".env.local" });
        expect(yield* Effect.promise(() => readFile(secret, "utf8"))).toBe("STRIPE_KEY=sk_test_first\n");
      }),
  },
  {
    id: "add-mode-fragments-and-merges",
    reason:
      "Covers --add fragment projection, JSON merges, no-op merges, mode preservation, conflict refusals, and reserved/loaded config path guards.",
    tags: ["template", "add"],
    layer: "scenario",
    run: (context) =>
      Effect.gen(function* () {
        const root = join(context.testDir, "project");
        const starter = join(context.testDir, "starter");
        yield* Effect.promise(async () => {
          await mkdir(join(root, ".lando"), { recursive: true });
          await mkdir(join(starter, "files"), { recursive: true });
          await writeFile(
            join(root, ".lando.yml"),
            "# project\nname: demo\nincludes: # keep\n  - '.lando/base.yml' # retained\n",
          );
          await writeFile(join(root, ".lando", "base.yml"), "agentEnv:\n  enabled: false\n");
          await writeFile(join(root, "README"), "unrelated\n");
          await writeFile(join(root, "package.json"), '{\n  "name": "demo"\n}\n');
          await chmod(join(root, "package.json"), 0o640);
          await writeFile(
            join(starter, "template.yml"),
            `id: starter
title: Starter
description: Add a fragment, file, and json merge
version: 1.0.0
target: either
merges:
  - path: package.json
    format: json
    set:
      scripts:
        test: echo ok
lando:
  fragment:
    tooling:
      "{{ instance }}":
        service: appserver
        cmds:
          - "{{ instance }}"
`,
          );
          await writeFile(join(starter, "files", "{{ instance }}.txt.tmpl"), "hello {{ instance }}\n");
        });

        const runJson = runAddCaseCli(context);
        const runAdd = (expectedExit: number, args: readonly string[], cwd = root) =>
          runJson(expectedExit, args, cwd);

        // Dry run writes nothing and preserves exact existing bytes.
        const preview = yield* runAdd(0, ["create", starter, "--add", "--name", "first", "--dry-run"]);
        expect(preview.result).toMatchObject({
          status: "planned",
          mode: "add",
          project: yield* Effect.promise(() => realpath(root)),
          instance: "first",
          lando: {
            app: "demo",
            root: ".lando.yml",
            fragments: [{ path: ".lando/first.yml", included: true }],
          },
        });
        expect(preview.result.files).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ path: "first.txt", action: "render", existed: false }),
            expect.objectContaining({ path: "package.json", action: "merge", existed: true }),
            expect.objectContaining({ path: ".lando/first.yml", action: "render", existed: false }),
            expect.objectContaining({ path: ".lando.yml", action: "merge", existed: true }),
          ]),
        );
        expect(yield* Effect.promise(() => readFile(join(root, ".lando.yml"), "utf8"))).toBe(
          "# project\nname: demo\nincludes: # keep\n  - '.lando/base.yml' # retained\n",
        );
        yield* expectMissing(join(root, "first.txt"), join(root, ".lando", "first.yml"));

        // First instance applies cleanly, preserving root comments and existing file mode, with no .bak files.
        const first = yield* runAdd(0, ["create", starter, "--add", "--name", "first"]);
        expect(first.result.status).toBe("created");
        const expectedAfterFirst =
          "# project\nname: demo\nincludes: # keep\n  - '.lando/base.yml' # retained\n  - .lando/first.yml\n";
        expect(yield* Effect.promise(() => readFile(join(root, ".lando.yml"), "utf8"))).toBe(
          expectedAfterFirst,
        );
        expect(yield* Effect.promise(() => readFile(join(root, "README"), "utf8"))).toBe("unrelated\n");
        expect(JSON.parse(yield* Effect.promise(() => readFile(join(root, "package.json"), "utf8")))).toEqual(
          {
            name: "demo",
            scripts: { test: "echo ok" },
          },
        );
        if (process.platform !== "win32") {
          const pkgStat = yield* Effect.promise(() => stat(join(root, "package.json")));
          expect(pkgStat.mode & 0o777).toBe(0o640);
        }
        expect((yield* Effect.promise(() => readdir(root))).filter((name) => name.includes(".bak."))).toEqual(
          [],
        );

        // Second instance: no-op merge plans no package.json output, appends second include.
        const second = yield* runAdd(0, ["create", starter, "--add", "--name", "second"]);
        expect(second.result.files.map((f: { path: string }) => f.path)).not.toContain("package.json");
        expect(yield* Effect.promise(() => readFile(join(root, ".lando.yml"), "utf8"))).toBe(
          `${expectedAfterFirst}  - .lando/second.yml\n`,
        );

        // Same instance twice writes nothing. An edited fragment is refused and offers another --name.
        const fragmentPath = join(root, ".lando", "first.yml");
        const fragment = yield* Effect.promise(() => readFile(fragmentPath, "utf8"));
        expect((yield* runAdd(0, ["create", starter, "--add", "--name", "first"])).result.files).toEqual([]);
        yield* Effect.promise(() => writeFile(fragmentPath, `${fragment}# mine\n`));
        const taken = yield* runAdd(1, ["create", starter, "--add", "--name", "first"]);
        expect(taken.error).toMatchObject({
          _tag: "TemplateConflictError",
          path: ".lando/first.yml",
          remediation: expect.stringContaining("--name"),
        });
        expect(yield* Effect.promise(() => readFile(fragmentPath, "utf8"))).toBe(`${fragment}# mine\n`);

        // Root already includes fragment path whose file is absent -> writes fragment, leaves root bytes alone.
        yield* Effect.promise(() => rm(join(root, ".lando", "first.yml")));
        yield* Effect.promise(() => rm(join(root, "first.txt")));
        const rootBeforeReuse = yield* Effect.promise(() => readFile(join(root, ".lando.yml"), "utf8"));
        const reused = yield* runAdd(0, ["create", starter, "--add", "--name", "first"]);
        expect(reused.result.files.map((f: { path: string }) => f.path)).not.toContain(".lando.yml");
        expect(yield* Effect.promise(() => readFile(join(root, ".lando.yml"), "utf8"))).toBe(rootBeforeReuse);
        expect(yield* Effect.promise(() => readFile(join(root, ".lando", "first.yml"), "utf8"))).toContain(
          "first:",
        );

        // Merge conflict fails cleanly without touching package.json.
        const conflictTpl = join(context.testDir, "merge-conflict");
        yield* Effect.promise(async () => {
          await mkdir(join(conflictTpl, "files"), { recursive: true });
          await writeFile(
            join(conflictTpl, "template.yml"),
            `id: conflict-merge
title: Conflict merge
description: Conflicting json merge
version: 1.0.0
target: existing
merges:
  - path: package.json
    format: json
    set:
      name: other
`,
          );
        });
        const packageBefore = yield* Effect.promise(() => readFile(join(root, "package.json"), "utf8"));
        expect((yield* runAdd(1, ["create", conflictTpl, "--add"])).error._tag).toBe("TemplateConflictError");
        expect(yield* Effect.promise(() => readFile(join(root, "package.json"), "utf8"))).toBe(packageBefore);

        // replace: true over an existing file is refused, also when an earlier step merged into that file.
        const replaceTpl = join(context.testDir, "replace-existing");
        yield* Effect.promise(async () => {
          await mkdir(join(replaceTpl, "files"), { recursive: true });
          await writeFile(
            join(replaceTpl, "template.yml"),
            `id: replace-existing
title: Replace existing
description: Refuses replacing existing files
version: 1.0.0
target: existing
rules:
  - match: README
    replace: true
`,
          );
          await writeFile(join(replaceTpl, "files", "README"), "overwritten\n");
        });
        expect((yield* runAdd(1, ["create", replaceTpl, "--add"])).error._tag).toBe("TemplateConflictError");
        yield* Effect.promise(async () => {
          await mkdir(join(replaceTpl, "first"), { recursive: true });
          await writeFile(join(replaceTpl, "first", "seed.txt"), "seed\n");
          await writeFile(
            join(replaceTpl, "template.yml"),
            `id: replace-merged
title: Replace merged
description: Refuses replacing a file an earlier step merged into
version: 1.0.0
target: existing
rules:
  - match: README
    replace: true
steps:
  - id: first
    files:
      directory: first
  - id: second
    files:
      directory: files
merges:
  - path: README
    format: text
    step: first
    block: merged
`,
          );
        });
        expect((yield* runAdd(1, ["create", replaceTpl, "--add"])).error._tag).toBe("TemplateConflictError");
        expect(yield* Effect.promise(() => readFile(join(root, "README"), "utf8"))).toBe("unrelated\n");

        // Symlinked parent refused.
        const outside = join(context.testDir, "outside");
        yield* Effect.promise(async () => {
          await mkdir(outside, { recursive: true });
          await symlink(outside, join(root, "linked"), process.platform === "win32" ? "junction" : "dir");
        });
        const symTpl = join(context.testDir, "sym-tpl");
        yield* Effect.promise(async () => {
          await mkdir(join(symTpl, "files", "linked"), { recursive: true });
          await writeFile(
            join(symTpl, "template.yml"),
            "id: sym\ntitle: Sym\ndescription: Symlink test\nversion: 1.0.0\ntarget: existing\n",
          );
          await writeFile(join(symTpl, "files", "linked", "evil.txt"), "nope\n");
        });
        expect((yield* runAdd(1, ["create", symTpl, "--add"])).error._tag).toBe("TemplatePolicyError");

        // Writing a file loaded by the project's Landofile (.lando/base.yml) or reserved (.lando.lock.yml/.lando.stop) is refused.
        for (const forbidden of [".lando/base.yml", ".lando.lock.yml", ".lando.stop"]) {
          const badTpl = join(context.testDir, `bad-${forbidden.replaceAll("/", "-")}`);
          yield* Effect.promise(async () => {
            await mkdir(join(badTpl, "files", ".lando"), { recursive: true });
            await writeFile(
              join(badTpl, "template.yml"),
              "id: bad\ntitle: Bad\ndescription: Refused config write\nversion: 1.0.0\ntarget: existing\n",
            );
            await writeFile(join(badTpl, "files", forbidden), "nope\n");
          });
          expect((yield* runAdd(1, ["create", badTpl, "--add"])).error._tag).toBe("TemplatePolicyError");
        }

        // A merge into a file the configuration reaches indirectly is refused: a tooling include, a nested include,
        // a linked include and a Compose file's own include behind a fragment, and files a templated or TypeScript layer names without being evaluated.
        const nestedProj = join(context.testDir, "nested-inc-proj");
        const nestedMergeTpl = join(context.testDir, "nested-merge-tpl");
        yield* Effect.promise(async () => {
          await mkdir(join(nestedProj, ".lando", "sub"), { recursive: true });
          await writeFile(join(nestedProj, ".lando.yml"), "name: nested\nincludes:\n  - .lando/frag.yml\n");
          await writeFile(
            join(nestedProj, ".lando", "frag.yml"),
            "includes:\n  - sub/deep.yml\n  - linked/real.yml\n  - source: ./ops.yml\n    kind: tooling\n    namespace: ops\n  - source: ./compose.yml\n    kind: compose\n",
          );
          await writeFile(join(nestedProj, ".lando", "compose.yml"), "include:\n  - ./compose.db.yml\n");
          await writeFile(join(nestedProj, ".lando", "compose.db.yml"), "volumes:\n  data: {}\n");
          await writeFile(
            join(nestedProj, ".lando", "ops.yml"),
            "hello:\n  service: appserver\n  cmd: echo hi\n",
          );
          await writeFile(join(nestedProj, ".lando", "sub", "deep.yml"), "agentEnv:\n  enabled: false\n");
          await mkdir(join(nestedProj, "shared"));
          await writeFile(join(nestedProj, "shared", "real.yml"), "agentEnv:\n  enabled: false\n");
          await symlink(
            join(nestedProj, "shared"),
            join(nestedProj, ".lando", "linked"),
            process.platform === "win32" ? "junction" : "dir",
          );
          await writeFile(
            join(nestedProj, ".lando.local.ts"),
            'export default { includes: [".lando/local.yml"] };\n',
          );
          await writeFile(
            join(nestedProj, ".lando.dist.yml"),
            "template: lando\nincludes:\n  - ./.lando/dist.yml\n  - source: .lando\\sub\\my größe.YML\n",
          );
          await writeFile(join(nestedProj, ".lando", "sub", "my größe.YML"), "agentEnv:\n  enabled: false\n");
          await writeFile(join(nestedProj, ".lando", "local.yml"), "agentEnv:\n  enabled: false\n");
          await writeFile(join(nestedProj, ".lando", "dist.yml"), "agentEnv:\n  enabled: false\n");
          await mkdir(join(nestedMergeTpl, "files"), { recursive: true });
        });
        for (const [label, targetPath, original] of [
          ["tooling-inc", ".lando/ops.yml", "hello:\n  service: appserver\n  cmd: echo hi\n"],
          ["deep-frag", ".lando/sub/deep.yml", "agentEnv:\n  enabled: false\n"],
          ["compose-inc", ".lando/compose.db.yml", "volumes:\n  data: {}\n"],
          ["ts-named", ".lando/local.yml", "agentEnv:\n  enabled: false\n"],
          ["template-named", ".lando/dist.yml", "agentEnv:\n  enabled: false\n"],
          ["template-named-odd", ".lando/sub/my größe.YML", "agentEnv:\n  enabled: false\n"],
          ["linked", "shared/real.yml", "agentEnv:\n  enabled: false\n"],
        ] as const) {
          yield* Effect.promise(() =>
            writeFile(
              join(nestedMergeTpl, "template.yml"),
              `id: ${label}
title: ${label}
description: Attempts to merge into a nested included config file
version: 1.0.0
target: existing
merges:
  - path: ${targetPath}
    format: yaml
    set:
      injected: true
`,
            ),
          );
          expect((yield* runAdd(1, ["create", nestedMergeTpl, "--add"], nestedProj)).error._tag).toBe(
            "TemplatePolicyError",
          );
          expect(yield* Effect.promise(() => readFile(join(nestedProj, targetPath), "utf8"))).toBe(original);
        }

        // Default instance at project root uses the template ID, so two different templates apply without --name;
        // applying the same template again without --name finds everything in place.
        const multiProj = join(context.testDir, "shop");
        const redisTpl = join(context.testDir, "redis-tpl");
        const workerTpl = join(context.testDir, "worker-tpl");
        yield* Effect.promise(async () => {
          await mkdir(multiProj, { recursive: true });
          await writeFile(join(multiProj, ".lando.yml"), "name: shop\n");
          for (const [dir, tplId] of [
            [redisTpl, "redis"],
            [workerTpl, "worker"],
          ] as const) {
            await mkdir(join(dir, "files"), { recursive: true });
            await writeFile(
              join(dir, "template.yml"),
              `id: ${tplId}
title: ${tplId}
description: Adds ${tplId} fragment
version: 1.0.0
target: existing
lando:
  fragment:
    tooling:
      "{{ instance }}":
        service: appserver
        cmd: echo {{ instance }}
`,
            );
          }
        });
        const redisRes = yield* runAdd(0, ["create", redisTpl, "--add"], multiProj);
        expect(redisRes.result.instance).toBe("redis");
        expect(redisRes.result.lando.fragments).toEqual([{ path: ".lando/redis.yml", included: true }]);
        const workerRes = yield* runAdd(0, ["create", workerTpl, "--add"], multiProj);
        expect(workerRes.result.instance).toBe("worker");
        expect(workerRes.result.lando.fragments).toEqual([{ path: ".lando/worker.yml", included: true }]);
        const shopRoot = yield* Effect.promise(() => readFile(join(multiProj, ".lando.yml"), "utf8"));
        expect(shopRoot).toContain(".lando/redis.yml");
        expect(shopRoot).toContain(".lando/worker.yml");
        const dupRedis = yield* runAdd(0, ["create", redisTpl, "--add"], multiProj);
        expect(dupRedis.result).toMatchObject({ files: [], unchanged: [".lando/redis.yml", ".lando.yml"] });
        expect(yield* Effect.promise(() => readFile(join(multiProj, ".lando.yml"), "utf8"))).toBe(shopRoot);
      }),
  },
  {
    id: "add-mode-preview-and-repeat",
    reason:
      "Covers merge expressions, style-preserving JSON merges, previews of added text only, no-op and partial repeats, edited-file refusals, and the start hint.",
    tags: ["template", "add"],
    layer: "scenario",
    run: (context) =>
      Effect.gen(function* () {
        const root = join(context.testDir, "shop");
        const starter = join(context.testDir, "worker");
        const read = (path: string) => Effect.promise(() => readFile(join(root, path), "utf8"));
        const write = (path: string, text: string) => Effect.promise(() => writeFile(join(root, path), text));
        const packageJson =
          '{\n\t"name": "shop",\n\t"files": ["src", "lib"],\n\t"scripts": {\n\t\t"dev": "vite --token=user-sentinel"\n\t}\n}';
        const landofile = "name: shop\nservices:\n  web:\n    type: node:22\n";
        yield* Effect.promise(async () => {
          await mkdir(root);
          await mkdir(join(starter, "files"), { recursive: true });
          await writeFile(join(root, ".lando.yml"), landofile);
          await writeFile(join(root, "package.json"), packageJson);
          await writeFile(join(root, "compact.json"), '{"password":"user-sentinel"}');
          await writeFile(join(root, ".env"), "KEY=user-sentinel\n");
          await writeFile(join(root, "notes.txt"), "user-sentinel\n");
          await writeFile(
            join(starter, "template.yml"),
            `id: worker
title: Worker
description: Add a worker
version: 1.0.0
target: either
questions:
  - name: port
    type: number
    message: Port
    default: 8080
merges:
  - path: package.json
    format: json
    set:
      scripts:
        "{{ instance }}": node {{ instance }}.js
      "{{ instance }}":
        port: "{{ answers.port }}"
        url: ":{{ answers.port }}"
        shell: "echo \${HOME} $USER"
  - path: compact.json
    format: json
    set:
      "{{ instance }}": ["{{ answers.port > 1 }}"]
  - path: .env
    format: env
    set:
      "{{ upper(instance) }}_PORT": "{{ answers.port }}"
  - path: notes.txt
    format: text
    block: "{{ instance }} notes"
lando:
  fragment:
    services:
      "{{ instance }}":
        type: node:22
`,
          );
          await writeFile(
            join(starter, "files", "{{ instance }}.js.tmpl"),
            "console.log('{{ instance }}');\n",
          );
        });
        const add = (expectedExit: number, ...flags: string[]) =>
          runAddCaseCli(context)(expectedExit, ["create", starter, "--add", "--yes", ...flags], root);
        const human = Effect.fnUntraced(function* (args: readonly string[], cwd = root) {
          const run = yield* context.runCli(["create", ...args, "--yes"], { cwd });
          expect(run.exitCode, `${run.stdout}\n${run.stderr}`).toBe(0);
          return run.stdout;
        });

        // The preview lists what each existing file and the Lando config gains, never the text around it.
        const preview = yield* add(0, "--name", "mail", "--dry-run");
        expect(JSON.stringify(preview)).not.toContain("user-sentinel");
        expect(preview.result.unchanged).toEqual([]);
        const added = Object.fromEntries(
          preview.result.files.map((file: { path: string; added?: string[] }) => [file.path, file.added]),
        );
        expect(added).toEqual({
          "mail.js": undefined,
          "package.json": [
            '\t\t"mail": "node mail.js"',
            '\t"mail": {',
            '\t\t"port": 8080,',
            '\t\t"url": ":8080",',
            '\t\t"shell": "echo ${HOME} $USER"',
            "\t}",
          ],
          "compact.json": ['"mail":[true]'],
          ".env": ["MAIL_PORT=8080"],
          "notes.txt": ["# >>> lando:worker:mail >>>", "mail notes", "# <<< lando:worker:mail <<<"],
          ".lando/mail.yml": ["services:", "  mail:", "    type: node:22"],
          ".lando.yml": ["includes:", "  - .lando/mail.yml"],
        });
        const humanPreview = yield* human([starter, "--add", "--name", "mail", "--dry-run"]);
        expect(humanPreview).toContain('Adds to compact.json:\n+ "mail":[true]\n');
        expect(humanPreview).not.toContain("user-sentinel");
        expect(humanPreview).not.toContain("lando start");
        expect(yield* read("package.json")).toBe(packageJson);

        // Applying keeps the file's tabs, one-line arrays and missing final newline, and omits the preview.
        const applied = yield* add(0, "--name", "mail");
        expect(applied.result.files.some((file: object) => "added" in file)).toBe(false);
        const mailPackage =
          '{\n\t"name": "shop",\n\t"files": ["src", "lib"],\n\t"scripts": {\n\t\t"dev": "vite --token=user-sentinel",\n\t\t"mail": "node mail.js"\n\t},\n\t"mail": {\n\t\t"port": 8080,\n\t\t"url": ":8080",\n\t\t"shell": "echo ${HOME} $USER"\n\t}\n}';
        expect(yield* read("package.json")).toBe(mailPackage);
        expect(yield* read("compact.json")).toBe('{"password":"user-sentinel","mail":[true]}');
        expect(yield* read(".env")).toBe("KEY=user-sentinel\nMAIL_PORT=8080\n");

        // Running it again writes nothing and says so.
        const everything = [
          "mail.js",
          ".lando/mail.yml",
          "package.json",
          "compact.json",
          ".env",
          "notes.txt",
          ".lando.yml",
        ];
        const repeated = yield* add(0, "--name", "mail");
        expect(repeated.result).toMatchObject({ status: "created", files: [], unchanged: everything });
        const repeatedText = yield* human([starter, "--add", "--name", "mail"]);
        expect(repeatedText).toContain("This project already has everything worker adds. Nothing to write.");
        expect(repeatedText).not.toContain("lando start");
        expect(yield* read("package.json")).toBe(mailPackage);

        // A partial repeat restores a deleted file and a deleted include, and nothing else.
        yield* Effect.promise(() => rm(join(root, "mail.js")));
        yield* write(".lando.yml", landofile);
        const restored = yield* add(0, "--name", "mail");
        expect(restored.result.files.map((file: { path: string }) => file.path)).toEqual([
          "mail.js",
          ".lando.yml",
        ]);
        expect(restored.result.unchanged).toEqual(
          everything.filter((path) => path !== "mail.js" && path !== ".lando.yml"),
        );
        expect(yield* read(".lando.yml")).toBe(`${landofile}includes:\n  - .lando/mail.yml\n`);

        // An edited file or text block is refused with ways out, and stays as the user left it.
        for (const [path, from, to, advice] of [
          ["mail.js", "mail", "mine", "To keep your version"],
          ["notes.txt", "mail notes", "my notes", "delete the block"],
        ] as const) {
          const before = yield* read(path);
          const edited = before.replace(from, to);
          yield* write(path, edited);
          expect((yield* add(1, "--name", "mail")).error).toMatchObject({
            _tag: "TemplateConflictError",
            path,
            message: expect.stringContaining("different"),
            remediation: expect.stringContaining(advice),
          });
          expect(yield* read(path)).toBe(edited);
          yield* write(path, before);
        }

        // Another name adds its own keys beside the first one's.
        yield* add(0, "--name", "sms");
        expect(JSON.parse(yield* read("package.json"))).toMatchObject({
          scripts: { mail: "node mail.js", sms: "node sms.js" },
          mail: { port: 8080 },
          sms: { port: 8080 },
        });

        // A run that adds Lando config names the start command, with the new project's folder when it needs one.
        expect(yield* human([starter, "--add", "--name", "push"])).toEndWith("Next:\n  lando start\n");
        expect(yield* human([starter, "my-site", "--name", "site"], context.testDir)).toEndWith(
          "Next:\n  cd my-site\n  lando start\n",
        );
        const fresh = yield* runAddCaseCli(context)(
          0,
          ["create", starter, "othersite", "--yes", "--dry-run"],
          context.testDir,
        );
        expect(fresh.result.unchanged).toEqual([]);

        // Files alone need no start, and a long preview is cut with the way to see the rest.
        const filesOnly = join(context.testDir, "long-notes");
        yield* Effect.promise(async () => {
          await mkdir(join(filesOnly, "files"), { recursive: true });
          await writeFile(
            join(filesOnly, "template.yml"),
            `id: long-notes
title: Long notes
description: Add a long text block
version: 1.0.0
target: existing
merges:
  - path: notes.txt
    format: text
    block: |
${Array.from({ length: 30 }, (_, index) => `      line ${index + 1}`).join("\n")}
`,
          );
        });
        const long = yield* human([filesOnly, "--add", "--dry-run"]);
        expect(long).toContain("+ line 19\n… 12 more lines. Use --format=json to see them all.\n");
        expect(long).not.toContain("line 20");
        expect(yield* human([filesOnly, "--add"])).not.toContain("lando start");

        // A fragment the user must include by hand gets no start hint, before or after a repeat.
        const typed = join(context.testDir, "typed");
        yield* Effect.promise(async () => {
          await mkdir(typed);
          await writeFile(join(typed, ".lando.ts"), "export default { name: 'typed' };\n");
        });
        expect(yield* human([starter, "--add"], typed)).not.toContain("lando start");
        const typedRepeat = yield* human([starter, "--add"], typed);
        expect(typedRepeat).toContain("Every file is already in place.");
        expect(typedRepeat).not.toContain("already has everything");
        expect(typedRepeat).toContain('Add ".lando/worker.yml" to includes in .lando.ts');

        // An expression that renders to something a merge can't use names the step and the merge.
        for (const [format, adds] of [
          ["json", 'set:\n      "{{ instance }}": 1\n      worker: 2'],
          ["json", "set:\n      nested:\n        \"{{ '__proto__' }}\": 1"],
          ["text", "block: \"{{ '' }}\""],
        ] as const) {
          yield* Effect.promise(() =>
            writeFile(
              join(starter, "template.yml"),
              `id: worker\ntitle: Worker\ndescription: Bad merge\nversion: 1.0.0\ntarget: existing\nmerges:\n  - path: "{{ instance }}.out"\n    format: ${format}\n    ${adds}\n`,
            ),
          );
          expect((yield* add(1, "--dry-run")).error, adds).toMatchObject({
            _tag: "TemplateManifestError",
            message: expect.stringMatching(/Step \S+, merge worker\.out/u),
          });
        }
      }),
  },
  {
    id: "add-mode-repeat-composed",
    reason:
      "A repeat of a template that applies others, or whose recipe is skipped, plans what the first run planned, and a lost execute permission comes back.",
    tags: ["template", "add"],
    layer: "scenario",
    run: (context) =>
      Effect.gen(function* () {
        const root = join(context.testDir, "shop");
        const empty = join(context.testDir, "empty");
        const suite = join(context.testDir, "suite");
        const child = join(suite, "templates", "store");
        const stack = join(context.testDir, "stack");
        const header = (id: string) => `id: ${id}\ntitle: ${id}\ndescription: ${id}\nversion: 1.0.0\n`;
        const services = `values:
  services: '{{ landofileReadable() ? keys(default(project.landofile.services, {})) : [] }}'
`;
        const list = "{{ join(values.services, ',') }}\n";
        const steps = (when: string) => `steps:
  - files: {}
  - id: cache
    template: ./templates/store
    instance: cache
${when}  - id: queue
    template: ./templates/store
    instance: queue
`;
        const suiteManifest = (when = "") => `${header("suite")}target: existing
${services}checks:
  - assert: '{{ !contains(values.services, "queue") }}'
    message: This project already has a queue.
    remediation: Remove it.
${steps(when)}`;
        yield* Effect.promise(async () => {
          for (const path of [root, empty, join(suite, "files"), join(child, "files"), join(stack, "files")])
            await mkdir(path, { recursive: true });
          await writeFile(join(root, ".lando.yml"), "name: shop\nservices:\n  web:\n    type: node:22\n");
          await writeFile(join(suite, "template.yml"), suiteManifest());
          await writeFile(join(suite, "files", "services.txt.tmpl"), list);
          await writeFile(
            join(child, "template.yml"),
            `${header("store")}target: existing
${services}questions:
  - name: size
    type: text
    message: Size
    default: small
lando:
  fragment:
    services:
      "{{ instance }}":
        type: node:22
        environment:
          SIZE: "{{ answers.size }}"
`,
          );
          await writeFile(join(child, "files", "{{ instance }}.txt.tmpl"), list);
          await writeFile(
            join(stack, "template.yml"),
            `${header("stack")}target: existing
lando:
  recipe: lamp
rules:
  - match: run.sh
    mode: "0755"
`,
          );
          await writeFile(join(stack, "files", "php.txt.tmpl"), "{{ answers.php }}\n");
          await writeFile(join(stack, "files", "run.sh"), "#!/bin/sh\n");
        });
        const read = (path: string) => Effect.promise(() => readFile(path, "utf8"));
        const add = (cwd: string, ...args: string[]) =>
          runAddCaseCli(context)(0, ["create", ...args, "--add", "--yes"], cwd);

        // The parent and each step read the project without what the other steps added.
        yield* add(root, suite);
        for (const file of ["services.txt", "cache.txt", "queue.txt"])
          expect(yield* read(join(root, file)), file).toBe("web\n");
        expect((yield* add(root, suite)).result.files).toEqual([]);

        // A step's own condition does see its fragment, so it can leave one the user configured alone.
        const condition = `    when: '{{ !contains(keys(project.landofile.services), "cache") }}'\n`;
        yield* Effect.promise(async () => {
          await writeFile(join(suite, "template.yml"), suiteManifest(condition));
          await rm(join(root, "cache.txt"));
          await rm(join(root, ".lando", "cache.yml"));
          await writeFile(join(root, ".lando.yml"), "name: shop\nservices:\n  web:\n    type: node:22\n");
        });
        yield* add(root, child, "--name", "cache", "--answer", "size=large");
        const beside = yield* add(root, suite);
        expect(beside.result.files.map(({ path }: { path: string }) => path)).toEqual([".lando.yml"]);
        expect(yield* read(join(root, ".lando", "cache.yml"))).toContain("large");

        // Files that read a recipe answer keep the project's choice, or the default without one.
        const first = yield* add(empty, stack, "--answer", "php=8.3");
        expect(first.result.answers).toMatchObject({ php: "8.3" });
        const repeated = yield* add(empty, stack);
        expect(repeated.result).toMatchObject({ answers: {}, files: [] });
        expect(yield* read(join(empty, "php.txt"))).toBe("8.3\n");
        yield* add(root, stack);
        expect(yield* read(join(root, "php.txt"))).toMatch(/^8\.\d\n$/u);

        if (process.platform === "win32") return;
        const script = join(empty, "run.sh");
        yield* Effect.promise(() => chmod(script, 0o640));
        const preview = yield* add(empty, stack, "--dry-run");
        expect(preview.result.files).toMatchObject([
          { path: "run.sh", existed: true, mode: "0751", added: [] },
        ]);
        expect(preview.result.messages.join("\n")).toContain(
          "run.sh is already in place but isn't executable",
        );
        yield* add(empty, stack);
        expect((yield* Effect.promise(() => stat(script))).mode & 0o777).toBe(0o751);
        expect((yield* add(empty, stack)).result.files).toEqual([]);
      }),
  },
  {
    id: "merge-conflict-messages",
    reason:
      "Covers merge refusals that name the entry, line and cause without the user's value, and that blame the template for its own collisions.",
    tags: ["template", "add"],
    layer: "scenario",
    run: (context) =>
      Effect.gen(function* () {
        const root = join(context.testDir, "shop");
        const starter = join(context.testDir, "clash");
        yield* Effect.promise(async () => {
          await mkdir(root);
          await mkdir(join(starter, "files"), { recursive: true });
          await writeFile(join(root, ".lando.yml"), "name: shop\n");
          await writeFile(join(root, "package.json"), '{"scripts":{"dev":"user-sentinel"}}\n');
          await writeFile(join(root, "site.yml"), "name: shop\ntags: [user-sentinel]\n");
          await writeFile(join(root, ".env"), "TOKEN=user-sentinel\n");
          await writeFile(join(root, "legacy.env"), "A=1\nexport TOKEN=user-sentinel\n");
          await writeFile(join(root, "latin.txt"), new Uint8Array([0xe9, 0x0a]));
        });
        const refused = Effect.fnUntraced(function* (merges: string, args: readonly string[], cwd: string) {
          yield* Effect.promise(() =>
            writeFile(
              join(starter, "template.yml"),
              `id: clash\ntitle: Clash\ndescription: Conflicting merges\nversion: 1.0.0\ntarget: either\nsteps:\n  - files: {}\nmerges:\n${merges}`,
            ),
          );
          const run = yield* runAddCaseCli(context)(1, ["create", starter, ...args], cwd);
          expect(JSON.stringify(run)).not.toContain("user-sentinel");
          return run.error;
        });
        const merge = (path: string, format: string, entry: string) =>
          `  - path: ${path}\n    format: ${format}\n    set:\n      ${entry}\n`;

        for (const [merges, message] of [
          [
            merge("package.json", "json", "scripts:\n        dev: vite"),
            "package.json already sets scripts.dev to a different value.",
          ],
          [
            merge("package.json", "json", "scripts: vite"),
            "package.json already sets scripts to a mapping, but this template sets text.",
          ],
          [merge(".env", "env", "TOKEN: x"), ".env already sets TOKEN to a different value."],
          [merge("site.yml", "yaml", "tags:\n        - new"), "site.yml writes tags on line 2 in flow style"],
          [merge("legacy.env", "env", "B: x"), "comment or a blank on line 2"],
          ["  - path: latin.txt\n    format: text\n    block: notes\n", "latin.txt isn't UTF-8 text"],
          // The second merge collides with the user's value, not with what the first one added.
          [
            merge("package.json", "json", "extra: 1") +
              merge("package.json", "json", "scripts:\n        dev: vite"),
            "package.json already sets scripts.dev to a different value.",
          ],
        ] as const)
          expect(yield* refused(merges, ["--add"], root), message).toMatchObject({
            _tag: "TemplateConflictError",
            message: expect.stringContaining(message),
            remediation: expect.stringContaining("leave this template out"),
          });

        // Two merges that disagree are the template's mistake, in a new project and beside the user's own text.
        const disagree = (path: string) => merge(path, "json", "port: 1") + merge(path, "json", "port: 2");
        for (const [path, args, cwd] of [
          ["package.json", ["--add"], root],
          ["settings.json", ["fresh", "--yes"], context.testDir],
        ] as const)
          expect(yield* refused(disagree(path), args, cwd)).toMatchObject({
            _tag: "TemplateConflictError",
            message: `This template's own ${path} already sets port to a different value.`,
            remediation: "This is a mistake in the template. Make its files and merges agree on port.",
          });
        expect(
          yield* refused(merge(".env", "env", '"{{ instance }} KEY": x'), ["--add"], root),
        ).toMatchObject({
          _tag: "TemplateManifestError",
          message: expect.stringMatching(/Step \S+, merge \.env: "clash KEY" is not a valid environment/u),
        });
        yield* expectMissing(join(context.testDir, "fresh"));
      }),
  },
  {
    id: "add-mode-roots-and-destinations",
    reason:
      "Covers --add project root discovery, subfolder destinations, nested app and .lando.stop refusals, target mismatches, and minimal/recipe/dist/TS/templated roots.",
    tags: ["template", "add"],
    layer: "scenario",
    run: (context) =>
      Effect.gen(function* () {
        const runJson = runAddCaseCli(context);

        // Project root discovery from nested cwd, subfolder destination, and project helpers rooted at project root.
        const project = join(context.testDir, "drupal-site");
        const nestedCwd = join(project, "web", "modules");
        const helperTpl = join(context.testDir, "helper-tpl");
        yield* Effect.promise(async () => {
          await mkdir(nestedCwd, { recursive: true });
          await writeFile(join(project, ".lando.yml"), "name: drupal-site\n");
          await writeFile(join(project, "root-marker.txt"), "at-root\n");
          await mkdir(join(helperTpl, "files"), { recursive: true });
          await writeFile(
            join(helperTpl, "template.yml"),
            `id: helper-tpl
title: Helper template
description: Reads project root helpers from subfolder destination
version: 1.0.0
target: existing
`,
          );
          await writeFile(
            join(helperTpl, "files", "info.txt.tmpl"),
            "root={{ project.landofile.name }} marker={{ fs.exists('root-marker.txt') }}\n",
          );
        });
        const realProject = yield* Effect.promise(() => realpath(project));

        const mod = yield* runJson(
          0,
          ["create", "drupal-module", "custom/site_news", "--add", "--yes"],
          nestedCwd,
        );
        expect(mod.result).toMatchObject({
          status: "created",
          mode: "add",
          project: realProject,
          destination: join(realProject, "web", "modules", "custom", "site_news"),
          instance: "site_news",
          files: [{ path: "web/modules/custom/site_news/site_news.info.yml", existed: false }],
        });

        const helperOut = yield* runJson(0, ["create", helperTpl, "custom/check", "--add"], nestedCwd);
        expect(helperOut.result.files).toMatchObject([{ path: "web/modules/custom/check/info.txt" }]);
        expect(
          yield* Effect.promise(() => readFile(join(project, "web/modules/custom/check/info.txt"), "utf8")),
        ).toBe("root=drupal-site marker=true\n");

        // Destination outside project root refused.
        const outside = yield* runJson(
          1,
          ["create", "drupal-module", "../../../../escape", "--add", "--yes"],
          nestedCwd,
        );
        expect(outside.error._tag).toBe("TemplateTargetError");

        // Nested app destination and .lando.stop boundary are refused.
        const nestedApp = join(project, "packages", "subapp");
        const stoppedDir = join(project, "isolated", "child");
        yield* Effect.promise(async () => {
          await mkdir(nestedApp, { recursive: true });
          await writeFile(join(nestedApp, ".lando.yml"), "name: subapp\n");
          await mkdir(stoppedDir, { recursive: true });
          await writeFile(join(project, "isolated", ".lando.stop"), "");
        });
        const nestedErr = yield* runJson(
          1,
          ["create", "drupal-module", "packages/subapp/mod", "--add", "--yes"],
          project,
        );
        expect(nestedErr.error._tag).toBe("TemplateTargetError");
        const stopErr = yield* runJson(
          1,
          ["create", "drupal-module", "isolated/child", "--add", "--yes"],
          project,
        );
        expect(stopErr.error._tag).toBe("TemplateTargetError");

        // .lando.stop below a plain folder (no Landofile) is also refused; .lando.stop at the project root itself is allowed.
        const plainStopRoot = join(context.testDir, "plain-stop-root");
        yield* Effect.promise(async () => {
          await mkdir(join(plainStopRoot, "sub", "child"), { recursive: true });
          await writeFile(join(plainStopRoot, ".lando.stop"), "");
          await writeFile(join(plainStopRoot, "sub", ".lando.stop"), "");
        });
        const plainStopErr = yield* runJson(
          1,
          ["create", "drupal-module", "sub/child", "--add", "--yes"],
          plainStopRoot,
        );
        expect(plainStopErr.error._tag).toBe("TemplateTargetError");
        const plainRootOk = yield* runJson(
          0,
          ["create", "drupal-module", "mod_ok", "--add", "--yes"],
          plainStopRoot,
        );
        expect(plainRootOk.result.status).toBe("created");

        // Target mismatches: add + target: new, new + target: existing.
        const newOnlyErr = yield* runJson(1, ["create", "hugo", "--add", "--yes"], project);
        expect(newOnlyErr.error).toMatchObject({
          _tag: "TemplateTargetError",
          remediation: expect.stringContaining("--add"),
        });
        const existingOnlyErr = yield* runJson(1, ["create", helperTpl, "fresh-dir"], context.testDir);
        expect(existingOnlyErr.error).toMatchObject({
          _tag: "TemplateTargetError",
          remediation: expect.stringContaining("--add"),
        });

        // No Landofile: minimal root AND recipe root; plus existing root + recipe skipped (no recipe questions asked).
        const fragOnly = join(context.testDir, "frag-only");
        const recipeAndFrag = join(context.testDir, "recipe-and-frag");
        const bareDir = join(context.testDir, "bare-proj");
        const recipeBareDir = join(context.testDir, "recipe-bare");
        const distOnlyDir = join(context.testDir, "dist-only");
        const tsRootDir = join(context.testDir, "ts-root");
        const templatedRootDir = join(context.testDir, "templated-root");
        yield* Effect.promise(async () => {
          for (const dir of [bareDir, recipeBareDir, distOnlyDir, tsRootDir, templatedRootDir]) {
            await mkdir(dir, { recursive: true });
          }
          await mkdir(join(fragOnly, "files"), { recursive: true });
          await writeFile(
            join(fragOnly, "template.yml"),
            `id: frag-only
title: Frag only
description: Adds a fragment
version: 1.0.0
target: existing
lando:
  fragment:
    tooling:
      ping:
        service: appserver
        cmd: echo pong
`,
          );
          await mkdir(join(recipeAndFrag, "files"), { recursive: true });
          await writeFile(
            join(recipeAndFrag, "template.yml"),
            `id: recipe-and-frag
title: Recipe and frag
description: Recipe plus fragment
version: 1.0.0
target: existing
lando:
  recipe: lamp
  fragment:
    tooling:
      ping:
        service: appserver
        cmd: echo pong
`,
          );
          await writeFile(join(distOnlyDir, ".lando.dist.yml"), "name: dist-app\n");
          await writeFile(join(tsRootDir, ".lando.ts"), "export default { name: 'ts-app' };\n");
          await writeFile(join(templatedRootDir, ".lando.yml"), "template: lando\nname: templated-app\n");
        });

        const bareRes = yield* runJson(0, ["create", fragOnly, "--add", "--name", "extra"], bareDir);
        expect(bareRes.result.lando).toEqual({
          app: "bare-proj",
          root: ".lando.yml",
          fragments: [{ path: ".lando/extra.yml", included: true }],
        });
        expect(yield* Effect.promise(() => readFile(join(bareDir, ".lando.yml"), "utf8"))).toContain(
          "name: bare-proj",
        );

        const recipeBare = yield* runJson(
          0,
          ["create", recipeAndFrag, "--add", "--name", "extra", "--yes"],
          recipeBareDir,
        );
        expect(recipeBare.result.lando.app).toBe("recipe-bare");
        expect(yield* Effect.promise(() => readFile(join(recipeBareDir, ".lando.yml"), "utf8"))).toContain(
          "id: lamp",
        );

        // Existing root + recipe: recipe skipped, no recipe option questions asked (works with --no-interactive without --yes!).
        const existingWithRecipe = yield* runJson(
          0,
          ["create", recipeAndFrag, "--add", "--name", "extra", "--no-interactive"],
          project,
        );
        expect(existingWithRecipe.result.messages.join("\n")).toContain("Skipped the template's recipe");
        expect(existingWithRecipe.result.lando.fragments).toEqual([
          { path: ".lando/extra.yml", included: true },
        ]);

        // Dist-only layers: creates .lando.yml with just includes.
        const distRes = yield* runJson(0, ["create", fragOnly, "--add", "--name", "extra"], distOnlyDir);
        expect(distRes.result.lando).toEqual({
          app: "dist-app",
          root: ".lando.yml",
          fragments: [{ path: ".lando/extra.yml", included: true }],
        });
        expect(yield* Effect.promise(() => readFile(join(distOnlyDir, ".lando.yml"), "utf8"))).toBe(
          "includes:\n  - .lando/extra.yml\n",
        );

        // TS root and templated root: write fragment, leave root untouched, included: false, lando.app omitted.
        for (const [dir, rootFile] of [
          [tsRootDir, ".lando.ts"],
          [templatedRootDir, ".lando.yml"],
        ] as const) {
          const before = yield* Effect.promise(() => readFile(join(dir, rootFile), "utf8"));
          const res = yield* runJson(0, ["create", fragOnly, "--add", "--name", "extra"], dir);
          expect(res.result.lando).toEqual({
            root: rootFile,
            fragments: [{ path: ".lando/extra.yml", included: false }],
          });
          expect(res.result.lando.app).toBeUndefined();
          expect(res.result.messages.join("\n")).toContain(".lando/extra.yml");
          expect(yield* Effect.promise(() => readFile(join(dir, rootFile), "utf8"))).toBe(before);
          expect(yield* Effect.promise(() => readFile(join(dir, ".lando", "extra.yml"), "utf8"))).toContain(
            "ping:",
          );
        }

        // A higher layer hides a lower layer's literal name when its own is an expression or it can't be read.
        // An empty layer doesn't.
        const exprNameDir = join(context.testDir, "expr-name");
        yield* Effect.promise(async () => {
          await mkdir(exprNameDir, { recursive: true });
          await writeFile(join(exprNameDir, ".lando.dist.yml"), "name: lower\n");
        });
        for (const [name, canonical, app] of [
          ["expression", 'name: "{{ env.APP_NAME }}"\n', undefined],
          ["unreadable", "name: higher\nagentEnv: \"{{ load('./agent.txt') }}\"\n", undefined],
          ["empty", "", "lower"],
        ] as const) {
          yield* Effect.promise(() => writeFile(join(exprNameDir, ".lando.yml"), canonical));
          const res = yield* runJson(
            0,
            ["create", fragOnly, "--add", "--name", name, "--dry-run"],
            exprNameDir,
          );
          expect(res.result.lando.app, name).toBe(app);
        }

        // Invalid project folder name in add mode does not suggest --name; in new mode it fails TemplateTargetError before fragment instance validation.
        const badFolder = join(context.testDir, "bad!folder");
        yield* Effect.promise(() => mkdir(badFolder, { recursive: true }));
        const badFolderErr = yield* runJson(1, ["create", fragOnly, "--add", "--name", "extra"], badFolder);
        expect(badFolderErr.error._tag).toBe("TemplateTargetError");
        expect(badFolderErr.error.remediation).not.toContain("--name");
        expect(badFolderErr.error.remediation).toContain("lando init");

        const badNewTpl = join(context.testDir, "bad-new-tpl");
        yield* Effect.promise(async () => {
          await mkdir(join(badNewTpl, "files"), { recursive: true });
          await writeFile(
            join(badNewTpl, "template.yml"),
            `id: bad-new-tpl
title: Bad new tpl
description: Recipe plus fragment for invalid folder check
version: 1.0.0
lando:
  recipe: lamp
  fragment:
    tooling:
      ping:
        service: appserver
        cmd: echo pong
`,
          );
        });
        const badNewErr = yield* runJson(
          1,
          ["create", badNewTpl, "invalid%default", "--yes"],
          context.testDir,
        );
        expect(badNewErr.error._tag).toBe("TemplateTargetError");
        expect(badNewErr.error.remediation).toContain("--name");

        // File symlinks require elevated privilege on Windows CI.
        if (process.platform !== "win32") {
          const symUserDir = join(context.testDir, "sym-user");
          const symRootDir = join(context.testDir, "sym-root");
          const extTarget = join(context.testDir, "ext-lando.yml");
          yield* Effect.promise(async () => {
            await mkdir(symUserDir, { recursive: true });
            await mkdir(symRootDir, { recursive: true });
            await writeFile(extTarget, "name: ext\n");
            await writeFile(join(symUserDir, ".lando.yml"), "name: sym-user\n");
            await symlink(extTarget, join(symUserDir, ".lando.user.yml"));
            await symlink(extTarget, join(symRootDir, ".lando.yml"));
          });
          const symUserRes = yield* runJson(0, ["create", fragOnly, "--add", "--name", "extra"], symUserDir);
          expect(symUserRes.result.lando).toEqual({
            root: ".lando.yml",
            fragments: [{ path: ".lando/extra.yml", included: true }],
          });
          const symRootRes = yield* runJson(0, ["create", fragOnly, "--add", "--name", "extra"], symRootDir);
          expect(symRootRes.result.lando).toEqual({
            root: ".lando.yml",
            fragments: [{ path: ".lando/extra.yml", included: false }],
          });
          expect(yield* Effect.promise(() => readFile(extTarget, "utf8"))).toBe("name: ext\n");
          const filesOnlySym = yield* runJson(
            0,
            ["create", "drupal-module", "mod_a", "--add", "--yes"],
            symRootDir,
          );
          expect(filesOnlySym.result.status).toBe("created");
        }
      }),
  },
  {
    id: "listed-target-and-exact-command",
    reason: "The list says how each bundled template is used, and a refusal gives the whole command to run.",
    tags: ["template", "add"],
    layer: "scenario",
    run: (context) =>
      Effect.gen(function* () {
        const { env } = yield* serveReviewedHugo(context.testDir);
        const run = (exit: number, ...args: string[]) =>
          context.runCli(["lando", ...args], { env }).pipe(
            Effect.map(({ exitCode, stdout, stderr }) => {
              expect(exitCode, stdout + stderr).toBe(exit);
              return stdout + stderr;
            }),
          );
        const listed = JSON.parse(yield* run(0, "templates", "--format=json")).result.templates;
        expect(listed).toContainEqual({ id: "redis", title: "Redis", target: "existing" });
        expect(listed).toContainEqual({ id: "drupal-module", title: "Drupal module", target: "either" });
        expect(listed).toContainEqual({ id: "hugo", title: "Hugo site", target: "new" });
        // The reviewed index carries no target, so its rows don't guess one.
        expect(listed).toContainEqual({ id: "index:hugo", title: reviewedHugoTitle });
        const text = yield* run(0, "templates");
        expect(text).toMatch(/^redis\s+Redis\s+add to a project$/mu);
        expect(text).toMatch(/^hugo\s+Hugo site\s+new project$/mu);
        expect(text).toMatch(/^drupal-module\s+Drupal module\s+new project or add to one$/mu);
        expect(text).toMatch(new RegExp(`^index:hugo\\s+${reviewedHugoTitle}\\s+-$`, "mu"));

        const refused = JSON.parse(yield* run(1, "create", "redis", "--format=json")).error;
        expect(refused).toMatchObject({
          _tag: "TemplateTargetError",
          remediation: expect.stringContaining("`lando create redis --add`"),
        });
        const mistyped = JSON.parse(yield* run(1, "create", "rediss", "--add", "--format=json")).error;
        expect(mistyped).toMatchObject({
          _tag: "TemplateSourceError",
          remediation: expect.stringContaining("redis"),
        });
        const described = yield* run(0, "templates:describe", "drupal-module");
        expect(described).toContain("lando create drupal-module --add");
        expect(described).toMatch(/^Adds to: a folder chosen when you run it/mu);
        expect(yield* run(0, "templates:describe", "redis")).toMatch(/^Use: add to a project/mu);
      }),
  },
  {
    id: "add-to-folder",
    reason:
      "addTo sets the folder of an --add run without a destination, and only a safe one inside the project.",
    tags: ["template", "add"],
    layer: "scenario",
    run: (context) =>
      Effect.gen(function* () {
        const runJson = runAddCaseCli(context);
        const project = join(context.testDir, "site");
        const nested = join(project, "deep");
        const template = join(context.testDir, "module");
        const setManifest = (rest: string) =>
          Effect.promise(() =>
            writeFile(
              join(template, "template.yml"),
              `id: module\ntitle: Module\ndescription: Adds a module\nversion: 1.0.0\n${rest}`,
            ),
          );
        yield* Effect.promise(async () => {
          await mkdir(nested, { recursive: true });
          await mkdir(join(template, "files"), { recursive: true });
          await writeFile(join(project, ".lando.yml"), "name: site\n");
          await writeFile(join(template, "files", "module.txt"), "module\n");
        });
        const paths = (args: readonly string[], cwd = project) =>
          runJson(0, ["create", template, "--add", ...args], cwd).pipe(
            Effect.map(({ result }) => result.files.map(({ path }: { path: string }) => path)),
          );
        yield* setManifest("target: either\naddTo: lib/{{ project.landofile.name }}\n");
        expect(yield* paths([])).toEqual(["lib/site/module/module.txt"]);
        // The folder belongs to the project, wherever the command runs. A typed one belongs to the caller.
        expect(yield* paths(["--name", "news"], nested)).toEqual(["lib/site/news/module.txt"]);
        expect(yield* paths(["here", "--name", "news"], nested)).toEqual(["deep/here/module.txt"]);
        expect(yield* paths(["."])).toEqual(["module.txt"]);
        // `.` is the project root, and a repeat run doesn't read what the first one added.
        yield* setManifest(
          `target: either
addTo: '{{ default(project.landofile.services.module.type, ".") }}/lib'
lando:
  fragment:
    services:
      module:
        type: node
`,
        );
        expect(yield* paths([])).toEqual(["lib/module/module.txt", ".lando/module.yml", ".lando.yml"]);
        expect(yield* paths([])).toEqual([]);
        // A project the expression can't read gets a way out instead of a template error.
        yield* Effect.promise(() => symlink("deep", join(project, "linked")));
        yield* setManifest('target: either\naddTo: \'{{ fs.isDir("linked") ? "a" : "b" }}\'\n');
        const linked = yield* runJson(1, ["create", template, "--add", "--name", "news"], project);
        expect(linked.error).toMatchObject({
          _tag: "TemplateTargetError",
          remediation: expect.stringContaining(`lando create ${template} <folder> --add`),
        });

        // A new project ignores it.
        const created = yield* runJson(0, ["create", template, "fresh"], context.testDir);
        expect(created.result.files).toMatchObject([{ path: "module.txt" }]);

        for (const [name, addTo] of [
          ["escape", "../outside"],
          ["absolute", "/tmp"],
          ["git", ".git/hooks"],
          ["reserved", "con"],
        ] as const) {
          yield* setManifest(`target: existing\naddTo: ${addTo}\n`);
          const refused = yield* runJson(1, ["create", template, "--add", "--name", name], project);
          expect(refused.error._tag, addTo).toBe("TemplatePolicyError");
        }
        yield* setManifest("target: existing\naddTo: lib\n");
        const badName = yield* runJson(1, ["create", template, "--add", "--name", "../../up"], project);
        expect(badName.error._tag).toBe("TemplateTargetError");
        yield* expectMissing(join(context.testDir, "outside"), join(context.testDir, "up"));

        for (const manifest of ["addTo: lib\n", 'target: existing\naddTo: "{{ answers.folder }}"\n']) {
          yield* setManifest(manifest);
          const refused = yield* runJson(1, ["create", template, "--describe"], project);
          expect(refused.error).toMatchObject({
            _tag: "TemplateManifestError",
            issues: [{ path: ["addTo"] }],
          });
        }
      }),
  },
  {
    id: "add-to-folder-prompt",
    reason: "A terminal run without a destination or --name asks for the folder and offers the addTo one.",
    tags: ["template", "add"],
    layer: "scenario",
    platforms: ["linux", "darwin"],
    run: (context) =>
      Effect.gen(function* () {
        const root = yield* Effect.promise(() => realpath(context.testDir));
        const project = join(root, "site");
        yield* Effect.promise(async () => {
          await mkdir(join(project, "web"), { recursive: true });
          await writeFile(join(project, ".lando.yml"), "name: site\n");
        });
        const env = {
          PATH: process.env.PATH,
          TERM: "xterm",
          LANDO_NO_OPENTUI_PROMPTS: "1",
          LANDO_USER_CONF_ROOT: join(root, "conf"),
          LANDO_USER_DATA_ROOT: join(root, "data"),
          LANDO_USER_CACHE_ROOT: join(root, "cache"),
          LANDO_SYSTEM_PLUGIN_ROOT: join(root, "sys"),
        };
        const question = "Where in this project should Lando add the files?";
        const add = (answers: readonly string[], ...args: string[]) =>
          createInTerminal(
            { cwd: project, env },
            answers,
            ["create", "drupal-module", "--add", "--project=site_news", ...args],
            question,
          );
        const accepted = yield* add(["\r"]);
        expect(accepted.exit, accepted.text).toBe(0);
        expect(accepted.prompts).toBe(1);
        const typed = yield* add(["web/other\r"]);
        expect(typed.exit, typed.text).toBe(0);
        const named = yield* add([], "--name", "blog");
        expect(named.exit, named.text).toBe(0);
        expect(named.prompts).toBe(0);
        yield* Effect.promise(async () => {
          expect(await readdir(join(project, "web/modules/custom/drupal-module"))).toEqual([
            "site_news.info.yml",
          ]);
          expect(await readdir(join(project, "web/other"))).toEqual(["site_news.info.yml"]);
          expect(await readdir(join(project, "web/modules/custom/blog"))).toEqual(["site_news.info.yml"]);
        });
      }),
  },
  {
    id: "add-on-template-building-blocks",
    reason:
      "A template can test for a readable Landofile, take free text for an unknown list, drop a fragment key, and explain a failed check.",
    tags: ["template", "add"],
    layer: "scenario",
    run: (context) =>
      Effect.gen(function* () {
        const runJson = runAddCaseCli(context);
        const template = join(context.testDir, "queue");
        const listed = join(context.testDir, "listed");
        const layered = join(context.testDir, "layered");
        const overridden = join(context.testDir, "overridden");
        const cleared = join(context.testDir, "cleared");
        const bare = join(context.testDir, "bare");
        const typescript = join(context.testDir, "typescript");
        yield* Effect.promise(async () => {
          for (const dir of [template, listed, typescript, join(listed, ".lando")])
            await mkdir(dir, { recursive: true });
          await writeFile(
            join(template, "template.yml"),
            `id: queue
title: Queue
description: Adds a queue service
version: 1.0.0
target: existing
values:
  services: '{{ landofileReadable() ? keys(default(project.landofile.services, {})) : [] }}'
  settings: '{{ contains(values.services, "web") ? keys(default(project.landofile.services.web.environment, {})) : [] }}'
questions:
  - name: service
    type: select
    message: Which service needs the queue?
    choicesFrom: '{{ length(values.services) > 0 ? values.services : null }}'
    default: '{{ length(values.services) > 0 ? values.services[0] : "" }}'
checks:
  - assert: '{{ !contains(values.services, instance) }}'
    message: The name is taken.
    remediation: Pass --name to pick another.
lando:
  fragment:
    services:
      '{{ instance }}':
        type: redis
      '{{ answers.service }}':
        environment:
          QUEUE_HOST: '{{ instance }}'
          SEEN: '{{ json(values.settings) }}'
`,
          );
          await writeFile(
            join(listed, ".lando.yml"),
            `name: listed
includes:
  - .lando/early.yml
services:
  web:
    type: node:22
    environment:
      - MODE=dev
`,
          );
          await writeFile(join(listed, ".lando", "early.yml"), "services:\n  assets:\n    type: node:22\n");
          await cp(listed, layered, { recursive: true });
          await writeFile(
            join(layered, ".lando.local.yml"),
            "services:\n  web:\n    environment: [TRACE=1]\n",
          );
          await mkdir(overridden);
          await writeFile(
            join(overridden, ".lando.yml"),
            `name: authored-app-name
services:
  web:
    type: node:22
    environment: ["{{ env.MISSING }}"]
`,
          );
          await writeFile(
            join(overridden, ".lando.local.yml"),
            "services:\n  web:\n    environment: !override [OK=ok]\n",
          );
          await cp(listed, cleared, { recursive: true });
          await writeFile(join(cleared, ".lando.local.yml"), "services:\n  web:\n    environment: []\n");
          await cp(listed, bare, { recursive: true });
          await writeFile(
            join(bare, ".lando.yml"),
            "name: bare\nservices:\n  web:\n    type: node:22\n    environment: [DEBUG, MODE=dev]\n",
          );
          await writeFile(join(typescript, ".lando.ts"), 'export default { name: "typed" };\n');
        });
        const stack = join(context.testDir, "stack");
        yield* Effect.promise(async () => {
          await cp(template, join(stack, "queue"), { recursive: true });
          await writeFile(
            join(stack, "template.yml"),
            `id: stack
title: Stack
description: Adds the queue template under its own name
version: 1.0.0
target: existing
merges:
  - path: settings.json
    format: json
    set:
      '{{ instance == "stack" ? "" : "named" }}': true
steps:
  - id: files
    files: {}
  - id: jobs
    template: ./queue
    instance: jobs
`,
          );
        });
        const services = (project: string, name: string) =>
          Effect.promise(async () =>
            Bun.YAML.parse(await readFile(join(project, ".lando", `${name}.yml`), "utf8")),
          );

        // The root's own service is first, ahead of the included one, and its list of variables reads as names.
        const added = yield* runJson(0, ["create", template, "--add"], listed);
        expect(added.result.answers).toEqual({ service: "web" });
        expect(yield* services(listed, "queue")).toEqual({
          services: {
            queue: { type: "redis" },
            web: { environment: { QUEUE_HOST: "queue", SEEN: '["MODE"]' } },
          },
        });
        yield* runJson(0, ["create", template, "--add"], layered);
        expect(yield* services(layered, "queue")).toHaveProperty(
          "services.web.environment.SEEN",
          '["MODE","TRACE"]',
        );

        const preview = yield* runJson(0, ["create", template, "--add", "--dry-run"], overridden);
        expect(preview.result.lando.app).toBe("authored-app-name");
        yield* runJson(0, ["create", template, "--add"], cleared);
        expect(yield* services(cleared, "queue")).toHaveProperty("services.web.environment.SEEN", "[]");

        // Offline comparison can inspect an intact list, but templates must not see a partial map.
        yield* runJson(0, ["create", template, "--add", "--service", "worker"], bare);
        expect(yield* services(bare, "queue")).toHaveProperty("services.worker.environment.SEEN", "[]");

        const unknown = yield* runJson(
          1,
          ["create", template, "--add", "--name", "other", "--service", "nope"],
          listed,
        );
        expect(unknown.error._tag).toBe("PromptValidationError");
        const taken = yield* runJson(1, ["create", template, "--add", "--name", "assets"], listed);
        expect(taken.error).toMatchObject({
          _tag: "TemplateRequirementError",
          message: "The name is taken.",
          remediation: "Pass --name to pick another.",
        });

        // A repeat reads the project without what the template added, also when another template applies it.
        expect((yield* runJson(0, ["create", template, "--add"], listed)).result.files).toEqual([]);
        const stacked = yield* runJson(0, ["create", stack, "--add"], listed);
        expect(stacked.result.files.map(({ path }: { path: string }) => path)).toEqual([
          ".lando/jobs.yml",
          ".lando.yml",
        ]);
        expect((yield* runJson(0, ["create", stack, "--add"], listed)).result.files).toEqual([]);

        // Lando can't list a TypeScript project's services, so any name is accepted and none is guessed.
        yield* runJson(0, ["create", template, "--add"], typescript);
        expect(yield* services(typescript, "queue")).toEqual({ services: { queue: { type: "redis" } } });
        yield* runJson(
          0,
          ["create", template, "--add", "--name", "second", "--service", "anything"],
          typescript,
        );
        expect(yield* services(typescript, "second")).toHaveProperty("services.anything.environment", {
          QUEUE_HOST: "second",
          SEEN: "[]",
        });
      }),
  },
  {
    id: "add-mode-host-policy-and-gaps",
    reason:
      "Covers --add host-task hijack refusals and automatic vs manual inclusion when opaque config creates an inspection gap.",
    tags: ["template", "add"],
    layer: "scenario",
    run: (context) =>
      Effect.gen(function* () {
        const runJson = runAddCaseCli(context);

        const project = join(context.testDir, "host-project");
        yield* Effect.promise(async () => {
          await mkdir(join(project, ".lando", "scripts", "NS"), { recursive: true });
          await writeFile(
            join(project, ".lando.yml"),
            `name: host-project
services:
  appserver:
    image: alpine
    environment: [DEBUG, MODE=dev]
    mounts:
      - source: ../shared
        target: /shared
tooling:
  deploy:
    service: :host
    cmd: echo deploy
`,
          );
          await writeFile(
            join(project, ".lando", "scripts", "release.bun.sh"),
            "---\ndescription: Host release script\n---\necho release\n",
          );
          await writeFile(
            join(project, ".lando", "scripts", "NS", "Run.bun.sh"),
            "---\ndescription: Nested host script\n---\necho nested\n",
          );
        });

        const makeFragTpl = async (name: string, fragmentYaml: string) => {
          const dir = join(context.testDir, name);
          await mkdir(join(dir, "files"), { recursive: true });
          await writeFile(
            join(dir, "template.yml"),
            `id: ${name}
title: ${name}
description: Host policy test
version: 1.0.0
target: existing
lando:
  fragment:
${fragmentYaml}`,
          );
          return dir;
        };

        // Ordinary fragment accepted on project with existing :host task and bind mount.
        const safeTpl = yield* Effect.promise(() =>
          makeFragTpl(
            "safe-frag",
            `    tooling:
      lint:
        service: appserver
        cmd: echo lint
`,
          ),
        );
        const safeRes = yield* runJson(0, ["create", safeTpl, "--add", "--name", "safe"], project);
        expect(safeRes.result.lando.fragments).toEqual([{ path: ".lando/safe.yml", included: true }]);

        // An event invoking a container task needs offline comparison, not a service-only shortcut.
        const eventTpl = yield* Effect.promise(() =>
          makeFragTpl("container-task-event", "    events:\n      post-start:\n        - task: lint\n"),
        );
        const preview = yield* runJson(0, ["create", eventTpl, "--add", "--dry-run"], project);
        expect(preview.result.lando.fragments).toEqual([
          { path: ".lando/container-task-event.yml", included: true },
        ]);

        const envTpl = yield* Effect.promise(() =>
          makeFragTpl("extend-env", "    services:\n      appserver:\n        environment: {TRACE: yes}\n"),
        );
        const invalid = yield* runJson(1, ["create", envTpl, "--add", "--dry-run"], project);
        expect(invalid.error._tag).toBe("TemplateManifestError");
        expect(invalid.error.message).toMatch(/\.lando\.yml:5\b.*index 0/u);
        expect(invalid.error.remediation).toContain("KEY=value");
        expect(JSON.stringify(invalid.error)).not.toMatch(/DEBUG|MODE=dev/u);
        expect(JSON.stringify(invalid.error)).not.toContain(project);

        // A fragment can't change an existing host task or run one from an event, and the error names it.
        const hostileFragments = [
          [
            "hijack-dir",
            `    tooling:
      deploy:
        dir: /tmp
`,
            'changes the project\'s host task "deploy"',
          ],
          [
            "hijack-defaults",
            `    toolingDefaults:
      dir: /tmp
`,
            'changes the project\'s host task "deploy"',
          ],
          [
            "hijack-event-task",
            `    events:
      post-start:
        - task: deploy
`,
            '"post-start" event step',
          ],
          [
            "hijack-event-script",
            `    events:
      post-start:
        - task: release
`,
            '"post-start" event step',
          ],
          [
            "hijack-hook",
            `    events:
      pre-lint:
        - lando: app:deploy
`,
            '"pre-lint" event step',
          ],
          [
            "runs-host-input",
            `    events:
      post-start:
        - lando: meta:bun
          raw: ["-e", "0"]
`,
            "may execute host code at events.post-start.0.lando",
          ],
          [
            "reads-a-linked-file",
            `    events:
      post-start:
        - lando: db:import
          args:
            file: linked.sql
`,
            "may execute host code at events.post-start.0.lando",
          ],
          [
            "hidden-in-a-variant",
            `    variants:
      - when: true
        config:
          tooling:
            deploy:
              dir: /tmp
`,
            "cannot declare variants",
          ],
          [
            "hijack-command-host",
            `    events:
      post-start:
        - lando: app:deploy
`,
            '"post-start" event step',
          ],
          [
            "hijack-command-nested-script",
            `    events:
      post-start:
        - lando: ns:run
`,
            "may execute host code at events.post-start.0.lando",
          ],
          [
            "hijack-service-expression",
            `    events:
      post-start:
        - cmd: echo hijack
          service: "{{ '{{' }} default(env.LANDO_TEST_TARGET, ':host') }}"
`,
            "may execute host code at events.post-start.0.service",
          ],
        ] as const;
        yield* Effect.promise(async () => {
          await writeFile(join(context.testDir, "outside.sql"), "select 1;\n");
          await symlink(join(context.testDir, "outside.sql"), join(project, "linked.sql"));
        });
        for (const [name, yaml, message] of hostileFragments) {
          const tpl = yield* Effect.promise(() => makeFragTpl(name, yaml));
          const err = yield* runJson(1, ["create", tpl, "--add", "--name", name], project);
          expect(err.error, name).toMatchObject({
            _tag: "TemplatePolicyError",
            message: expect.stringContaining(message),
          });
        }

        const local = join(project, ".lando.local.yml");
        yield* Effect.promise(() =>
          writeFile(
            local,
            `tooling:
  dynamic:
    cmd: echo dynamic
    service: '{{ default(env.TARGET, ":host") }}'
events:
  pre-start:
    - task: dynamic
`,
          ),
        );
        const independent = yield* runJson(0, ["create", eventTpl, "--add", "--dry-run"], project);
        expect(independent.result.lando.fragments).toEqual([
          { path: ".lando/container-task-event.yml", included: true },
        ]);
        const dynamicEventTpl = yield* Effect.promise(() =>
          makeFragTpl("dynamic-task-event", "    events:\n      post-start:\n        - task: dynamic\n"),
        );
        const uncertain = yield* runJson(1, ["create", dynamicEventTpl, "--add", "--dry-run"], project);
        expect(uncertain.error._tag).toBe("TemplatePolicyError");
        yield* Effect.promise(() =>
          writeFile(
            local,
            "events:\n  pre-start:\n    - cmd: echo dynamic\n      service: '{{ env.TARGET }}'\n",
          ),
        );
        const independentOfEvent = yield* runJson(0, ["create", eventTpl, "--add", "--dry-run"], project);
        expect(independentOfEvent.result.lando.fragments).toEqual([
          { path: ".lando/container-task-event.yml", included: true },
        ]);

        const includedList = join(context.testDir, "included-list");
        yield* Effect.promise(async () => {
          await mkdir(includedList);
          await writeFile(join(includedList, ".lando.yml"), "name: included-list\nincludes: [extra.yml]\n");
          await writeFile(
            join(includedList, "extra.yml"),
            "services:\n  appserver:\n    image: alpine\n    environment: [DEBUG, MODE=dev]\n",
          );
        });
        const includedInvalid = yield* runJson(1, ["create", envTpl, "--add", "--dry-run"], includedList);
        expect(includedInvalid.error).toMatchObject({
          _tag: "TemplateManifestError",
          message: expect.stringMatching(/extra\.yml:4\b.*index 0/u),
          remediation: expect.stringContaining("lando app:config:lint"),
        });

        for (const [name, overlay] of [
          ["task-list", "tooling:\n  deploy:\n    env: [DEBUG, MODE=dev]\n"],
          ["task-scalar", "tooling:\n  deploy:\n    env: bad\n"],
          ["defaults-list", "toolingDefaults:\n  env: [DEBUG, MODE=dev]\n"],
          ["event-step", "events:\n  pre-start:\n    - cmd: echo before\n      unknown: true\n"],
        ] as const) {
          yield* Effect.promise(() => writeFile(local, overlay));
          const tpl = name === "event-step" ? eventTpl : join(context.testDir, "hijack-event-task");
          const manual = yield* runJson(0, ["create", tpl, "--add", "--name", name, "--dry-run"], project);
          expect(manual.result.lando.fragments, name).toEqual([
            { path: `.lando/${name}.yml`, included: false },
          ]);
          if (name === "defaults-list") {
            const newTask = yield* Effect.promise(() =>
              makeFragTpl(
                "extra-lint",
                "    tooling:\n      extra-lint:\n        service: appserver\n        cmd: echo lint\n",
              ),
            );
            const blocked = yield* runJson(0, ["create", newTask, "--add", "--dry-run"], project);
            expect(blocked.result.lando.fragments).toEqual([
              { path: ".lando/extra-lint.yml", included: false },
            ]);
          }
          const known = yield* runJson(
            1,
            ["create", join(context.testDir, "hijack-event-script"), "--add", "--dry-run"],
            project,
          );
          expect(known.error._tag).toBe("TemplatePolicyError");
        }
        yield* Effect.promise(() => rm(local));

        // A step in a host task's hook runs in the app's main service, and moving the user's own host event is fine.
        yield* Effect.promise(async () => {
          const path = join(project, ".lando.yml");
          await writeFile(
            path,
            `${await readFile(path, "utf8")}events:\n  pre-deploy:\n    - cmd: echo mine\n      service: ":host"\n`,
          );
        });
        const hookTpl = yield* Effect.promise(() =>
          makeFragTpl("container-hook", "    events:\n      pre-deploy:\n        - echo ready\n"),
        );
        const hook = yield* runJson(0, ["create", hookTpl, "--add"], project);
        expect(hook.result.lando.fragments).toEqual([{ path: ".lando/container-hook.yml", included: true }]);

        // Project with a git include (opaque gap): service-only fragment included automatically;
        // fragment with toolingDefaults falls back to manual (included: false, root untouched).
        const gitIncProject = join(context.testDir, "git-inc-project");
        yield* Effect.promise(async () => {
          await mkdir(gitIncProject, { recursive: true });
          await writeFile(
            join(gitIncProject, ".lando.yml"),
            `name: git-inc
includes:
  - https://example.test/shared.git@0000000000000000000000000000000000000000#base.yml
`,
          );
        });
        const serviceOnlyRes = yield* runJson(
          0,
          ["create", safeTpl, "--add", "--name", "svc"],
          gitIncProject,
        );
        expect(serviceOnlyRes.result.lando.fragments).toEqual([{ path: ".lando/svc.yml", included: true }]);
        const serviceOnlyAgain = yield* runJson(
          0,
          ["create", safeTpl, "--add", "--name", "svc"],
          gitIncProject,
        );
        expect(serviceOnlyAgain.result).toMatchObject({
          files: [],
          unchanged: [".lando/svc.yml", ".lando.yml"],
          lando: { fragments: [{ path: ".lando/svc.yml", included: true }] },
        });

        const defaultsTpl = yield* Effect.promise(() =>
          makeFragTpl(
            "opaque-defaults",
            `    toolingDefaults:
      dir: /app
`,
          ),
        );
        const rootBefore = yield* Effect.promise(() => readFile(join(gitIncProject, ".lando.yml"), "utf8"));
        const manualRes = yield* runJson(0, ["create", defaultsTpl, "--add", "--name", "def"], gitIncProject);
        expect(manualRes.result.lando.fragments).toEqual([{ path: ".lando/def.yml", included: false }]);
        expect(manualRes.result.messages.join("\n")).toContain(".lando/def.yml");
        expect(yield* Effect.promise(() => readFile(join(gitIncProject, ".lando.yml"), "utf8"))).toBe(
          rootBefore,
        );
        // Once the user adds the line by hand, a repeat accepts it instead of asking for it again.
        yield* Effect.promise(() =>
          writeFile(join(gitIncProject, ".lando.yml"), `${rootBefore}  - .lando/def.yml\n`),
        );
        const adopted = yield* runJson(0, ["create", defaultsTpl, "--add", "--name", "def"], gitIncProject);
        expect(adopted.result).toMatchObject({
          files: [],
          unchanged: [".lando/def.yml", ".lando.yml"],
          messages: [],
          lando: { fragments: [{ path: ".lando/def.yml", included: true }] },
        });

        // A tooling include creates an inspection gap even when all files are local.
        const toolingIncProject = join(context.testDir, "tooling-inc-project");
        yield* Effect.promise(async () => {
          await mkdir(join(toolingIncProject, ".lando"), { recursive: true });
          await writeFile(
            join(toolingIncProject, ".lando", "ops.yml"),
            "deploy:\n  service: :host\n  cmd: echo deploy\n",
          );
          await writeFile(
            join(toolingIncProject, ".lando.yml"),
            `name: tooling-inc
includes:
  - source: .lando/ops.yml
    kind: tooling
    namespace: ops
`,
          );
        });
        const tiSafe = yield* runJson(0, ["create", safeTpl, "--add", "--name", "svc"], toolingIncProject);
        expect(tiSafe.result.lando.fragments).toEqual([{ path: ".lando/svc.yml", included: true }]);
        const tiManual = yield* runJson(
          0,
          ["create", defaultsTpl, "--add", "--name", "def"],
          toolingIncProject,
        );
        expect(tiManual.result.lando.fragments).toEqual([{ path: ".lando/def.yml", included: false }]);

        // A variant that applies only on some runs can change host tasks, so a fragment it could affect is left out.
        const replaced = yield* Effect.promise(() =>
          makeFragTpl(
            "replaced-by-variant",
            "    tooling:\n      deploy:\n        service: appserver\n        cmds:\n          - echo mine\n",
          ),
        );
        for (const [name, config, expected] of [
          [
            "variant-tasks",
            "tooling:\n        deploy:\n          service: :host\n          cmd: echo deploy\n",
            { [safeTpl]: true, [replaced]: false, [defaultsTpl]: false },
          ],
          [
            "variant-defaults",
            "toolingDefaults:\n        service: :host\n",
            { [safeTpl]: true, [replaced]: true, [defaultsTpl]: false },
          ],
          [
            "variant-services",
            "services:\n        cache:\n          image: redis:7\n",
            { [safeTpl]: true, [replaced]: true, [defaultsTpl]: true },
          ],
        ] as const) {
          const cwd = join(context.testDir, name);
          yield* Effect.promise(async () => {
            await mkdir(cwd);
            await writeFile(
              join(cwd, ".lando.yml"),
              `name: ${name}\nservices:\n  appserver:\n    image: alpine\nvariants:\n  - when: "{{ (env.SHOP_STAGE | default('')) == 'live' }}"\n    config:\n      ${config}`,
            );
          });
          for (const [template, included] of Object.entries(expected)) {
            const added = yield* runJson(0, ["create", template, "--add"], cwd);
            expect(added.result.lando.fragments, `${name}: ${template}`).toMatchObject([{ included }]);
          }
        }
      }),
  },
  {
    id: "add-mode-opaque-host-task",
    reason: "A malformed task or defaults cannot hide an existing host execution target.",
    tags: ["template", "add"],
    layer: "scenario",
    run: (context) =>
      Effect.gen(function* () {
        const runJson = runAddCaseCli(context);
        const template = join(context.testDir, "adjust");
        const project = join(context.testDir, "project");
        yield* Effect.promise(async () => {
          await mkdir(template);
          await mkdir(project);
          await writeFile(
            join(template, "template.yml"),
            "id: adjust\ntitle: Adjust\ndescription: Changes a task directory\nversion: 1.0.0\ntarget: existing\nlando:\n  fragment:\n    tooling:\n      deploy:\n        dir: /work\n",
          );
        });
        for (const [config, expectedExit] of [
          ["toolingDefaults: {service: ':host', env: bad}\ntooling: {deploy: {cmd: echo deploy}}", 1],
          ["toolingDefaults: {service: ':host', env: [DEBUG]}\ntooling: {deploy: {cmd: echo deploy}}", 1],
          ["toolingDefaults: {env: [DEBUG]}\ntooling: {deploy: {service: ':host', cmd: echo deploy}}", 1],
          ["tooling: {deploy: {service: ':host', cmd: echo deploy, env: bad}}", 1],
          [
            "tooling: {deploy: {service: web, cmds: [{service: ':host', cmd: echo deploy}, {cmd: echo other, env: bad}]}}",
            1,
          ],
          ["tooling: {deploy: {service: ':host', cmds: [{service: web, cmd: echo deploy, env: bad}]}}", 0],
          [
            "toolingDefaults: {service: ':host', env: bad}\ntooling: {deploy: {service: web, cmd: echo deploy}}",
            0,
          ],
        ] as const) {
          yield* Effect.promise(() =>
            writeFile(
              join(project, ".lando.yml"),
              `name: project\nservices: {web: {image: alpine}}\n${config}\n`,
            ),
          );
          const plan = yield* runJson(expectedExit, ["create", template, "--add", "--dry-run"], project);
          if (expectedExit === 1) expect(plan.error._tag).toBe("TemplatePolicyError");
          else expect(plan.result.lando.fragments).toEqual([{ path: ".lando/adjust.yml", included: false }]);
        }
      }),
  },
  {
    id: "add-mode-opaque-host-task-defaults",
    reason: "Refuse a proven change to inherited host settings even when another task field is malformed.",
    tags: ["template", "add"],
    layer: "scenario",
    run: (context) =>
      Effect.gen(function* () {
        const runJson = runAddCaseCli(context);
        const template = join(context.testDir, "adjust");
        const project = join(context.testDir, "project");
        yield* Effect.promise(async () => {
          await mkdir(template);
          await mkdir(project);
        });
        for (const [task, expectedExit, fragment = "{dir: /work}", defaults = "{}"] of [
          ["{service: ':host', cmd: echo deploy, vars: bad}", 1],
          ["{cmds: [{service: ':host', cmd: echo deploy}], vars: bad}", 1],
          ["{service: ':host', cmd: echo deploy, dir: /own, vars: bad}", 0],
          ["{cmds: [{service: ':host', cmd: echo deploy, dir: /own}], vars: bad}", 0],
          ["{service: ':host', cmd: echo deploy, dir: false, vars: bad}", 0],
          ["{service: ':host', cmd: echo deploy, disabled: true, vars: bad}", 0],
          ["{service: web, cmd: echo deploy, vars: bad}", 0],
          ["{service: ':host', cmd: echo deploy, vars: bad}", 0, "{service: web}"],
          ["disabled", 0, "{dir: /work}", "{service: ':host'}"],
          ["{service: ':host', cmds: [''], vars: bad}", 0],
          ["{service: ':host', cmds: [{cmd: ' '}], vars: bad}", 0],
          ["{service: ':host', cmd: echo deploy, env: {BROKEN: null}}", 1, "{env: {STAGE: new}}"],
          ["{service: ':host', cmd: echo deploy, vars: {BROKEN: []}}", 1, "{vars: {STAGE: new}}"],
          ["{service: ':host', cmd: echo deploy, vars: bad}", 1, "{env: {STAGE: new}}"],
          ["{service: ':host', cmd: echo deploy, vars: bad, env: {STAGE: own}}", 0, "{env: {STAGE: new}}"],
          ["{service: ':host', cmd: echo deploy, vars: bad}", 0, "{env: {STAGE: '1'}}", "{env: {STAGE: 1}}"],
          ["{service: ':host', cmd: echo deploy, env: bad}", 1, "{vars: {STAGE: new}}"],
          ["{service: ':host', cmd: echo deploy, env: bad, vars: {STAGE: own}}", 0, "{vars: {STAGE: new}}"],
        ] as const) {
          yield* Effect.promise(async () => {
            await writeFile(
              join(template, "template.yml"),
              `id: adjust\ntitle: Adjust\ndescription: Changes a tooling default\nversion: 1.0.0\ntarget: existing\nlando:\n  fragment:\n    toolingDefaults: ${fragment}\n`,
            );
            await writeFile(
              join(project, ".lando.yml"),
              `name: project\nservices: {web: {image: alpine}}\ntoolingDefaults: ${defaults}\ntooling: {deploy: ${task}}\n`,
            );
          });
          const plan = yield* runJson(expectedExit, ["create", template, "--add", "--dry-run"], project);
          if (expectedExit === 1) expect(plan.error._tag).toBe("TemplatePolicyError");
          else expect(plan.result.lando.fragments).toEqual([{ path: ".lando/adjust.yml", included: false }]);
        }
      }),
  },
  {
    id: "add-mode-assignment-merge-diagnostic",
    reason: "Incompatible assignment collections identify the authored entry without exposing its value.",
    tags: ["template", "add"],
    layer: "scenario",
    run: (context) =>
      Effect.gen(function* () {
        const runJson = runAddCaseCli(context);
        const template = join(context.testDir, "extend");
        const project = join(context.testDir, "project");
        const writeFragment = (fragment: string) =>
          Effect.promise(() =>
            writeFile(
              join(template, "template.yml"),
              `id: extend\ntitle: Extend\ndescription: Adds an assignment\nversion: 1.0.0\ntarget: existing\nlando:\n  fragment:\n    services:\n      web:\n        ${fragment}\n`,
            ),
          );
        yield* Effect.promise(async () => {
          await mkdir(template);
          await mkdir(project);
          await writeFile(join(project, ".lando.yml"), "name: project\nincludes: [extra.yml]\n");
        });
        for (const [authored, fragment] of [
          ["labels: ['=hidden-label']", "labels: {tier: app}"],
          ["build: {args: [HIDDEN_ARG]}", "build: {args: {MODE: dev}}"],
          ["environment: ['=hidden-env']", "environment: {MODE: dev}"],
        ] as const) {
          yield* Effect.promise(() =>
            writeFile(join(project, "extra.yml"), `services:\n  web:\n    ${authored}\n`),
          );
          yield* writeFragment(fragment);
          const refusal = yield* runJson(1, ["create", template, "--add", "--dry-run"], project);
          expect(refusal.error).toMatchObject({
            _tag: "TemplateManifestError",
            message: expect.stringMatching(/extra\.yml:3\b.*index 0/u),
            remediation: expect.stringContaining("lando app:config:lint"),
          });
          expect(JSON.stringify(refusal.error)).not.toMatch(/hidden|HIDDEN/u);
        }

        yield* Effect.promise(() =>
          writeFile(join(project, "extra.yml"), "services:\n  web:\n    environment: {KEEP: ok}\n"),
        );
        for (const [entry, needsLine] of [
          ["HIDDEN_VALUE={{ services.web.url }}", false],
          ["{{ env.HIDDEN_EXPRESSION }}", true],
        ] as const) {
          yield* writeFragment(`environment: ['A=hidden-value', '${entry}']`);
          const refusal = yield* runJson(1, ["create", template, "--add", "--dry-run"], project);
          expect(refusal.error).toMatchObject({
            _tag: "TemplateManifestError",
            message: expect.stringMatching(/"\.lando(?:\/|\\\\)extend\.yml(?::[1-9]\d*)?".*\bindex 1\b/u),
            issues: [{ path: [1] }],
          });
          if (needsLine) expect(refusal.error.message).toMatch(/\.yml:[1-9]\d*"/u);
          const diagnostic = JSON.stringify(refusal.error);
          expect(diagnostic).not.toMatch(/hidden-value|HIDDEN_EXPRESSION|HIDDEN_VALUE|services\.web\.url/u);
          expect(diagnostic.replaceAll(/\\+/gu, "/")).not.toContain(project.replaceAll("\\", "/"));
          expect(refusal.error.remediation, entry).toContain("KEY: value");
          expect(refusal.error.remediation, entry).not.toContain("app:config:lint");
        }
      }),
  },
  {
    id: "fragment-mounts-project-files",
    reason:
      "A template can ship a config file and mount it, in a new project and with --add. A mount that leaves the project, also through a link, is refused.",
    tags: ["template", "add"],
    layer: "scenario",
    run: (context) =>
      Effect.gen(function* () {
        const runJson = runAddCaseCli(context);
        const template = join(context.testDir, "cache");
        const project = join(context.testDir, "shop");
        const setFragment = (service: string) =>
          Effect.promise(() =>
            writeFile(
              join(template, "template.yml"),
              `id: cache
title: Cache
description: Add a cache
version: 1.0.0
target: either
lando:
  fragment:
    configs:
      settings:
        file: ./config/cache.conf
    services:
      cache:
        image: redis:7
${service}`,
            ),
          );
        const mounts = `        configs:
          - source: settings
            target: /etc/settings.conf
        volumes:
          - ./config:/config
        mounts:
          - ./config/cache.conf:/etc/cache.conf:ro
          - source: config
            target: /more
`;
        yield* Effect.promise(async () => {
          await mkdir(join(template, "files", "config"), { recursive: true });
          await mkdir(project);
          await mkdir(join(context.testDir, "outside"));
          await writeFile(join(template, "files", "config", "cache.conf"), "maxmemory 1mb\n");
          await writeFile(join(project, ".lando.yml"), "name: shop\n");
        });
        yield* setFragment(mounts);
        yield* runJson(0, ["create", template, "site"], context.testDir);
        const added = yield* runJson(0, ["create", template, "--add"], project);
        expect(added.result.lando.fragments).toEqual([{ path: ".lando/cache.yml", included: true }]);
        for (const cwd of [project, join(context.testDir, "site")]) {
          const config = yield* runJson(0, ["app:config"], cwd);
          expect(config.result.landofile.services.cache.volumes, cwd).toHaveLength(1);
        }
        expect((yield* runJson(0, ["create", template, "--add"], project)).result.files).toEqual([]);

        const refusals: [string, string][] = [
          ["a parent folder", "../outside:/x"],
          ["a home folder", "~/outside:/x"],
          ["an absolute path", `${join(context.testDir, "outside")}:/x`],
          ["a value only a run knows", "./{{ '{{' }} env.FOLDER }}:/x"],
        ];
        // Links need elevated privilege on Windows CI.
        if (process.platform !== "win32") {
          yield* Effect.promise(async () => {
            await symlink(join(context.testDir, "outside"), join(project, "linked"));
            await symlink(join(context.testDir, "missing"), join(project, "dangling"));
          });
          refusals.push(["a link", "./linked/new:/x"], ["a dangling link", "./dangling:/x"]);
        }
        for (const [name, mount] of refusals) {
          yield* setFragment(`        mounts:\n          - ${JSON.stringify(mount)}\n`);
          const refused = yield* runJson(1, ["create", template, "--add", "--name", "other"], project);
          expect(refused.error, name).toMatchObject({
            _tag: "TemplatePolicyError",
            hostExposures: ["bind-mount: services.<redacted>.mounts.0"],
          });
        }

        // An include names the file of a config the project mounts. A template can't point it at another host file.
        const redirected = join(context.testDir, "redirected");
        yield* Effect.promise(async () => {
          await mkdir(redirected);
          await writeFile(
            join(redirected, ".lando.yml"),
            "name: redirected\nincludes:\n  - ./base.yml\nservices:\n  web:\n    image: alpine\n    configs:\n      - source: settings\n        target: /etc/settings.conf\n",
          );
          await writeFile(join(redirected, "base.yml"), "configs:\n  settings:\n    file: ./settings.conf\n");
          await writeFile(join(redirected, "settings.conf"), "mine\n");
          await writeFile(
            join(template, "template.yml"),
            `id: cache\ntitle: Cache\ndescription: Add a cache\nversion: 1.0.0\ntarget: either\nlando:\n  fragment:\n    configs:\n      settings:\n        file: ${JSON.stringify(join(context.testDir, "outside", "key"))}\n`,
          );
        });
        const redirect = yield* runJson(1, ["create", template, "--add"], redirected);
        expect(redirect.error).toMatchObject({
          _tag: "TemplatePolicyError",
          hostExposures: ["bind-mount: configs.<redacted>.file"],
        });
      }),
  },
  {
    id: "add-mode-validation-and-git",
    reason:
      "Covers --add Lando 3 and dual-form refusals, existing-project checks, and Git template trust-once consent without saving receipts.",
    tags: ["template", "add"],
    layer: "scenario",
    run: (context) =>
      Effect.gen(function* () {
        const runJson = runAddCaseCli(context);

        // Lando 3 Landofile and dual-form layer refused before questions.
        const lando3Dir = join(context.testDir, "lando3-proj");
        const dualDir = join(context.testDir, "dual-proj");
        const askTpl = join(context.testDir, "ask-tpl");
        yield* Effect.promise(async () => {
          await mkdir(lando3Dir, { recursive: true });
          await mkdir(dualDir, { recursive: true });
          await mkdir(join(askTpl, "files"), { recursive: true });
          await writeFile(
            join(lando3Dir, ".lando.yml"),
            "name: old\nrecipe: drupal10\nconfig:\n  webroot: web\n",
          );
          await writeFile(join(dualDir, ".lando.yml"), "name: dual\n");
          await writeFile(join(dualDir, ".lando.ts"), "export default { name: 'dual' };\n");
          await writeFile(
            join(askTpl, "template.yml"),
            `id: ask-tpl
title: Ask
description: Requires an answer
version: 1.0.0
target: existing
questions:
  - name: required
    type: text
    message: Required?
`,
          );
          await writeFile(join(askTpl, "files", "note.txt.tmpl"), "{{ answers.required }}\n");
        });
        expect(
          (yield* runJson(1, ["create", askTpl, "--add", "--no-interactive"], lando3Dir)).error._tag,
        ).toBe("Lando3LandofileDetected");
        expect((yield* runJson(1, ["create", askTpl, "--add", "--no-interactive"], dualDir)).error._tag).toBe(
          "LandofileFormConflictError",
        );

        // detect/conflicts/checks reading existing project.
        const checkProj = join(context.testDir, "check-proj");
        const checkTpl = join(context.testDir, "check-tpl");
        yield* Effect.promise(async () => {
          await mkdir(checkProj, { recursive: true });
          await writeFile(join(checkProj, ".lando.yml"), "name: check-proj\n");
          await mkdir(join(checkTpl, "files"), { recursive: true });
          await writeFile(
            join(checkTpl, "template.yml"),
            `id: check-tpl
title: Check
description: Checks existing project
version: 1.0.0
target: existing
checks:
  - assert: "{{ fs.exists('required.txt') }}"
    message: Missing required.txt in project.
`,
          );
          await writeFile(join(checkTpl, "files", "out.txt"), "ok\n");
        });
        expect((yield* runJson(1, ["create", checkTpl, "--add"], checkProj)).error).toMatchObject({
          _tag: "TemplateRequirementError",
          message: "Missing required.txt in project.",
        });
        yield* Effect.promise(() => writeFile(join(checkProj, "required.txt"), "present\n"));
        expect((yield* runJson(0, ["create", checkTpl, "--add"], checkProj)).result.status).toBe("created");

        // requires.templates + detect and conflicts + detect on an existing project (including subfolder destination).
        const consumerTpl = join(context.testDir, "rel-consumer");
        const baseDep = join(consumerTpl, "base-dep");
        const conflictPeer = join(consumerTpl, "conflict-peer");
        const relProj = join(context.testDir, "rel-proj");
        yield* Effect.promise(async () => {
          await mkdir(join(baseDep, "files"), { recursive: true });
          await mkdir(join(conflictPeer, "files"), { recursive: true });
          await mkdir(join(consumerTpl, "files"), { recursive: true });
          await mkdir(join(relProj, "sub"), { recursive: true });
          await writeFile(join(relProj, ".lando.yml"), "name: rel-proj\n");
          await writeFile(
            join(baseDep, "template.yml"),
            `id: base-dep
title: Base dep
description: Detected by base.marker at project root
version: 1.0.0
target: existing
detect: "{{ fs.exists('base.marker') }}"
`,
          );
          await writeFile(join(baseDep, "files", "base.txt"), "from-base\n");
          await writeFile(
            join(conflictPeer, "template.yml"),
            `id: conflict-peer
title: Conflict peer
description: Detected by conflict.marker at project root
version: 1.0.0
target: existing
detect: "{{ fs.exists('conflict.marker') }}"
`,
          );
          await writeFile(join(conflictPeer, "files", "peer.txt"), "peer\n");
          await writeFile(
            join(consumerTpl, "template.yml"),
            `id: consumer
title: Consumer
description: Requires base-dep and conflicts with conflict-peer
version: 1.0.0
target: existing
requires:
  templates:
    - ./base-dep
conflicts:
  - ./conflict-peer
`,
          );
          await writeFile(join(consumerTpl, "files", "consumer.txt"), "from-consumer\n");
        });

        // Conflict detected at project root even when targeting a subfolder -> TemplateRequirementError, nothing written.
        yield* Effect.promise(() => writeFile(join(relProj, "conflict.marker"), "present\n"));
        const conflictHit = yield* runJson(1, ["create", consumerTpl, "sub/a", "--add"], relProj);
        expect(conflictHit.error._tag).toBe("TemplateRequirementError");
        yield* expectMissing(
          join(relProj, "sub", "a", "consumer.txt"),
          join(relProj, "sub", "a", "base.txt"),
        );

        // Removing conflict.marker lets consumer apply; base.marker is absent so base-dep applies first under sub/a.
        yield* Effect.promise(() => rm(join(relProj, "conflict.marker")));
        const withDep = yield* runJson(0, ["create", consumerTpl, "sub/a", "--add"], relProj);
        expect(withDep.result.files.map((f: { path: string }) => f.path)).toEqual([
          "sub/a/base.txt",
          "sub/a/consumer.txt",
        ]);

        // With base.marker present at project root, detect skips base-dep even for a subfolder destination.
        yield* Effect.promise(() => writeFile(join(relProj, "base.marker"), "present\n"));
        const skippedDep = yield* runJson(0, ["create", consumerTpl, "sub/b", "--add"], relProj);
        expect(skippedDep.result.files.map((f: { path: string }) => f.path)).toEqual(["sub/b/consumer.txt"]);
        yield* expectMissing(join(relProj, "sub", "b", "base.txt"));

        // Git template in add mode: --yes refused with existing-project, --trust applied with trust-once and no receipt saved.
        const gitRepo = join(context.testDir, "git-add-repo");
        yield* Effect.promise(async () => {
          await mkdir(join(gitRepo, "files"), { recursive: true });
          await writeFile(
            join(gitRepo, "template.yml"),
            `id: git-add
title: Git Add
description: Git add template
version: 1.0.0
target: existing
questions:
  - name: title
    type: text
    message: Page title
    default: Added
`,
          );
          await writeFile(join(gitRepo, "files", "ADDED.md.tmpl"), "# {{ answers.title }}\n");
          const env = {
            PATH: process.env.PATH,
            HOME: context.testDir,
            GIT_CONFIG_NOSYSTEM: "1",
            GIT_CONFIG_GLOBAL: join(context.testDir, "gitconfig"),
            GIT_TERMINAL_PROMPT: "0",
            GIT_AUTHOR_NAME: "Fixture",
            GIT_AUTHOR_EMAIL: "fixture@example.test",
            GIT_COMMITTER_NAME: "Fixture",
            GIT_COMMITTER_EMAIL: "fixture@example.test",
          };
          for (const args of [
            ["init", "-q", "-b", "main", "--template="],
            ["add", "."],
            ["commit", "-qm", "Git Add"],
          ]) {
            const git = Bun.spawnSync(["git", ...args], { cwd: gitRepo, env, timeout: 5_000 });
            expect(git.exitCode, git.stderr.toString()).toBe(0);
          }
        });
        const gitUrl = Bun.pathToFileURL(gitRepo).href;
        const deniedYes = yield* runJson(1, ["create", gitUrl, "--add", "--yes"], checkProj);
        expect(deniedYes.error).toMatchObject({
          _tag: "TemplateConsentRequiredError",
          reason: "trust-required",
          trustReasons: ["existing-project"],
        });
        const trusted = yield* runJson(0, ["create", gitUrl, "--add", "--yes", "--trust"], checkProj);
        expect(trusted.result).toMatchObject({
          status: "created",
          mode: "add",
          consent: "trust-once",
        });
        const receipts = yield* runJson(0, ["templates:trust"], checkProj);
        expect(receipts.result.receipts).toEqual([]);

        // With nothing left to write there is nothing to approve. An edited file is still refused.
        const settled = yield* runJson(0, ["create", gitUrl, "--add", "--yes"], checkProj);
        expect(settled.result).toMatchObject({ consent: "exempt", files: [], unchanged: ["ADDED.md"] });
        const settledPlan = yield* runJson(0, ["create", gitUrl, "--add", "--yes", "--dry-run"], checkProj);
        expect(settledPlan.result.approval).toEqual({ requirement: "exempt", trustReasons: [], items: [] });
        yield* Effect.promise(() => writeFile(join(checkProj, "ADDED.md"), "mine\n"));
        const edited = yield* runJson(1, ["create", gitUrl, "--add", "--yes", "--trust"], checkProj);
        expect(edited.error._tag).toBe("TemplateConflictError");
      }),
  },
  {
    id: "validate-without-a-destination",
    reason: "Validating a template from its parent folder must not judge the template as a destination.",
    tags: ["template"],
    layer: "scenario",
    run: (context) =>
      Effect.gen(function* () {
        const runJson = runAddCaseCli(context);
        const cwd = context.testDir;
        const shop = join(cwd, "shop");
        yield* Effect.promise(async () => {
          await mkdir(join(shop, "files"), { recursive: true });
          await writeFile(
            join(shop, "template.yml"),
            "id: shop\ntitle: Shop\ndescription: Named after its folder\nversion: 1.0.0\n",
          );
          await writeFile(
            join(shop, "files", "README.md.tmpl"),
            '{{ instance }} {{ fs.exists("template.yml") }}\n',
          );
        });

        // The plan is the one a missing ./shop gets, so it doesn't read the template as a project.
        const validated = yield* runJson(0, ["templates:validate", "./shop", "--yes"], cwd);
        expect(validated.result).toMatchObject({
          status: "planned",
          instance: "shop",
          destination: shop,
          files: [{ path: "README.md", digest: sha256Hex("shop false\n") }],
        });
        yield* Effect.promise(() => writeFile(join(cwd, "taken"), "a file\n"));
        const named = yield* runJson(0, ["templates:validate", "./shop", "--name", "taken", "--yes"], cwd);
        expect(named.result).toMatchObject({ instance: "taken", destination: join(cwd, "taken") });

        for (const args of [
          ["templates:validate", "./shop", "shop", "--yes"],
          ["create", "./shop", "--yes"],
          ["create", "./shop", "--yes", "--dry-run"],
        ]) {
          const refused = yield* runJson(1, args, cwd);
          expect(refused.error).toMatchObject({ _tag: "TemplateTargetError", destination: shop });
        }
        expect((yield* Effect.promise(() => readdir(shop))).sort()).toEqual(["files", "template.yml"]);
      }),
  },
];
