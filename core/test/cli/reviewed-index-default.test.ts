import { test } from "bun:test";
import { strict as assert } from "node:assert";
import { access, cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createBufferedRendererIO } from "@lando/renderer/io";
import { InteractionService, type SelectSpec } from "@lando/sdk/services";
import { Effect, Layer } from "effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import { compiledCommandInputFromArgv } from "../../src/cli/command-input";
import { createSpec } from "../../src/cli/command-specs/templates";
import { runCli } from "../../src/cli/index";
import { CliInvocation } from "../../src/runtime/invocation-context";
import { makeLandoRuntime } from "../../src/runtime/layer";

const canonical = "https://raw.githubusercontent.com/lando/v4-preview/main/source-index.json";
test("default reviewed index admits only pinned files and preserves source precedence", async () => {
  const root = await mkdtemp(join(tmpdir(), "lando-default-index-"));
  try {
    const source = join(root, "source");
    const templateRoot = join(source, "starters/static-site");
    await mkdir(join(source, "starters"), { recursive: true });
    await cp(new URL("../../../starters/static-site/", import.meta.url), templateRoot, { recursive: true });
    const git = (...args: string[]) => {
      const result = Bun.spawnSync(["git", "-c", "core.hooksPath=/dev/null", ...args], {
        cwd: source,
        env: {
          PATH: process.env.PATH,
          HOME: root,
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_CONFIG_GLOBAL: join(root, "missing.gitconfig"),
        },
      });
      assert.equal(result.exitCode, 0, result.stderr.toString());
      return result.stdout.toString().trim();
    };
    git("init", "-q");
    git("add", ".");
    git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "Fixture");
    const commit = git("rev-parse", "HEAD");
    const input = `${Bun.pathToFileURL(source).href}@${commit}#starters/static-site`;
    const row = JSON.parse(await readFile(new URL("../../../source-index.json", import.meta.url), "utf8"));
    row.entries[0].locator.commit = commit;
    const document = JSON.stringify(row);
    let responseText = document;
    let responseStatus = 200;
    const env = {
      PATH: process.env.PATH,
      LANDO_PROVIDER: "no-such-provider",
      LANDO_USER_CONF_ROOT: join(root, "conf"),
      LANDO_USER_CACHE_ROOT: join(root, "cache"),
      LANDO_USER_DATA_ROOT: join(root, "data"),
    };
    const customUrl = "https://fixture.invalid/index.json";
    const globalUrl = "https://global.fixture.invalid/index.json";
    let lastIndexUrl: string | undefined;
    let offline = false;
    let indexRequests = 0;
    const client = HttpClient.make((request, url) => {
      if (![canonical, customUrl, globalUrl, "https://unused.fixture.invalid/index.json"].includes(url.href))
        return Effect.die(new Error("Unexpected HTTP request"));
      lastIndexUrl = url.href;
      indexRequests++;
      if (offline)
        return Effect.fail(
          new HttpClientError.HttpClientError({
            reason: new HttpClientError.TransportError({ request, cause: "Fixture offline" }),
          }),
        );
      return Effect.succeed(
        HttpClientResponse.fromWeb(request, new Response(responseText, { status: responseStatus })),
      );
    });

    const run = async (code: number, ...argv: string[]) => {
      const io = createBufferedRendererIO({ stdin: "" });
      let exit = 0;
      await runCli({
        argv: [...argv, "--format=json"],
        rootUrl: new URL("../../bin/lando.ts", import.meta.url).href,
        context: {
          cwd: root,
          env,
          io,
          serviceLayers: [Layer.succeed(HttpClient.HttpClient, client)],
          setExitCode: (value) => {
            exit = value;
          },
        },
      });
      assert.equal(exit, code, io.stdout() + io.stderr());
      return JSON.parse(io.stdout());
    };

    await run(0, "create", input, "--describe");
    assert.equal(indexRequests, 0);
    const invalid = await run(1, "create", "index:Bad_Name", "--describe");
    assert.equal(invalid.error.kind, "index-invalid-name");
    assert.equal(indexRequests, 0);
    const noSelection = await run(1, "create");
    assert.equal(noSelection.error._tag, "InteractionRequiredError");
    const stagedPlugin = await run(1, "create", "plugin:fixture/static-site", "--describe");
    assert.equal(stagedPlugin.error.kind, "plugin-template-unavailable");
    assert.equal(indexRequests, 0);
    responseStatus = 404;
    const missing = await run(1, "create", "index:static-site", "--describe");
    assert.equal(missing.error.kind, "index-unavailable");
    responseStatus = 200;
    responseText = "{";
    const malformed = await run(1, "create", "index:static-site", "--describe");
    assert.equal(malformed.error._tag, "SourceIndexDecodeError");
    assert.equal(malformed.error.kind, "invalid-json");
    responseText = '{"schemaVersion":1,"entries":[]}';
    const absent = await run(1, "create", "index:static-site", "--describe");
    assert.equal(absent.error.kind, "index-missing");
    responseText = document;
    const catalog = await run(0, "templates");
    assert.deepEqual(Object.keys(catalog.result), ["templates"]);
    assert.equal(catalog.result.templates.filter(({ id }: { id: string }) => id === "static-site").length, 1);
    const cacheFile = join(env.LANDO_USER_CACHE_ROOT, "source-index.json");
    const firstCached = await readFile(cacheFile, "utf8");
    await Bun.sleep(5);
    await run(0, "templates");
    assert.equal(await readFile(cacheFile, "utf8"), firstCached);
    const blockedCachePath = join(root, "blocked-cache-file");
    await writeFile(blockedCachePath, "not-a-directory", "utf8");
    const blockedCacheDir = join(root, "blocked-cache-dir");
    await mkdir(join(blockedCacheDir, "source-index.json"), { recursive: true });
    for (const cacheRoot of [blockedCachePath, blockedCacheDir]) {
      const blockedIo = createBufferedRendererIO({ stdin: "" });
      let blockedExit = 0;
      await runCli({
        argv: ["templates", "--format=json"],
        rootUrl: new URL("../../bin/lando.ts", import.meta.url).href,
        context: {
          cwd: root,
          env: { ...env, LANDO_USER_CACHE_ROOT: cacheRoot },
          io: blockedIo,
          serviceLayers: [Layer.succeed(HttpClient.HttpClient, client)],
          setExitCode: (value) => {
            blockedExit = value;
          },
        },
      });
      assert.equal(blockedExit, 0, blockedIo.stdout() + blockedIo.stderr());
      assert.equal(
        JSON.parse(blockedIo.stdout()).result.templates.filter(
          ({ id }: { id: string }) => id === "static-site",
        ).length,
        1,
      );
    }
    const bundled = await run(0, "create", "hugo", "--describe");
    assert.equal(bundled.result.id, "hugo");
    assert.equal(indexRequests, 7);
    const denied = await run(1, "create", "index:static-site", "denied");
    assert.equal(denied.error._tag, "TemplateConsentRequiredError");
    await assert.rejects(access(join(root, "denied")), { code: "ENOENT" });
    const wrong = JSON.parse(document);
    wrong.entries[0].runnableDigest = "a".repeat(64);
    responseText = JSON.stringify(wrong);
    const mismatch = await run(1, "create", "index:static-site", "mismatch", "--trust");
    assert.equal(mismatch.error.kind, "index-mismatch");
    await assert.rejects(access(join(root, "mismatch")), { code: "ENOENT" });
    responseText = document;
    const described = await run(0, "templates:describe", "static-site");
    assert.equal(described.result.source.kind, "index");
    const applied = await run(0, "create", "index:static-site", "online", "--yes");
    assert.equal(applied.result.source.kind, "index");
    responseText = "{";
    const malformedWithCache = await run(1, "create", "index:static-site", "--describe");
    assert.equal(malformedWithCache.error.kind, "invalid-json");
    responseText = document;
    responseStatus = 302;
    const redirect = await run(1, "create", "index:static-site", "--describe");
    assert.equal(redirect.error.kind, "index-response");
    responseStatus = 200;
    offline = true;
    await run(0, "create", "static-site", "offline", "--yes");
    for (const file of ["README.md", "index.html", "styles.css"]) {
      const expected = await readFile(join(templateRoot, "files", file));
      assert.deepEqual(await readFile(join(root, "online", file)), expected);
      assert.deepEqual(await readFile(join(root, "offline", file)), expected);
    }
    offline = false;
    const pick = async (destination: string, approve: boolean) => {
      const io = createBufferedRendererIO();
      const prompts: string[] = [];
      const result = await Effect.runPromise(
        createSpec.run(compiledCommandInputFromArgv("apps:create", [])).pipe(
          Effect.updateService(InteractionService, (service) => ({
            ...service,
            isInteractive: Effect.succeed(true),
            select: <A extends string | number | boolean>(spec: SelectSpec<A>) =>
              Effect.sync(() => {
                const selected = spec.choices
                  .map((choice) => (typeof choice === "object" ? choice.value : choice))
                  .find((value) => value === "index:static-site");
                assert.ok(selected, "The actual reviewed index choice is offered");
                prompts.push("template");
                return selected;
              }),
            prompt: (spec) =>
              Effect.sync(() => {
                assert.equal(spec.name, "destination");
                prompts.push("destination");
                return destination;
              }),
            confirm: () =>
              Effect.sync(() => {
                prompts.push("consent");
                return approve;
              }),
          })),
          Effect.provideService(HttpClient.HttpClient, client),
          Effect.provide(
            makeLandoRuntime({ bootstrap: "minimal", renderer: "plain" }) as Layer.Layer<unknown, unknown>,
          ),
          Effect.provideService(CliInvocation, { cwd: root, env, io, setExitCode: () => undefined }),
          Effect.result,
        ),
      );
      assert.deepEqual(prompts, ["template", "destination", "consent"], JSON.stringify(result));
      return result;
    };
    const declined = await pick("picker-denied", false);
    assert.equal(declined._tag, "Failure");
    assert.equal((declined.failure as { _tag: string })._tag, "TemplateConsentRequiredError");
    await assert.rejects(access(join(root, "picker-denied")), { code: "ENOENT" });
    const accepted = await pick("picker-approved", true);
    assert.equal(accepted._tag, "Success");
    assert.ok("status" in accepted.success && accepted.success.status === "created");
    assert.equal(accepted.success.source.kind, "index");
    for (const file of ["README.md", "index.html", "styles.css"])
      assert.deepEqual(
        await readFile(join(root, "picker-approved", file)),
        await readFile(join(templateRoot, "files", file)),
      );

    // Listing exposes a shadow while winning bundled creation never requests an index.
    const shadow = JSON.parse(document);
    shadow.entries[0].name = "hugo";
    responseText = JSON.stringify(shadow);
    const listing = await run(0, "templates");
    assert.deepEqual(listing.result.shadowed, ["hugo"]);
    const beforeBundled = indexRequests;
    await run(0, "create", "hugo", "--describe");
    assert.equal(indexRequests, beforeBundled);
    assert.equal((await run(0, "create", "index:hugo", "--describe")).result.source.kind, "index");

    responseText = document;
    await Bun.write(join(root, ".lando.yml"), `sources:\n  indexUrl: ${customUrl}\n`);
    await run(0, "create", "index:static-site", "--describe");
    assert.equal(lastIndexUrl, canonical);
    await Bun.write(join(env.LANDO_USER_CONF_ROOT, "config.yml"), `sources:\n  indexUrl: ${globalUrl}\n`);
    await run(0, "create", "index:static-site", "--describe");
    assert.equal(lastIndexUrl, globalUrl);
    await run(0, "create", "index:static-site", "--describe", "--index-url", customUrl);
    assert.equal(lastIndexUrl, customUrl);
    offline = true;
    await run(0, "create", "index:static-site", "--describe");
    await run(0, "create", "index:static-site", "--describe", "--index-url", customUrl);
    assert.equal(
      (
        await run(
          1,
          "create",
          "index:static-site",
          "--describe",
          "--index-url",
          "https://unused.fixture.invalid/index.json",
        )
      ).error.kind,
      "index-unavailable",
    );
    const beforeInvalid = indexRequests;
    assert.equal(
      (
        await run(
          1,
          "create",
          "index:static-site",
          "--describe",
          "--index-url",
          "https://fixture.invalid/index.json#fragment",
        )
      ).error.kind,
      "index-url",
    );
    assert.equal(indexRequests, beforeInvalid);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 60_000);
