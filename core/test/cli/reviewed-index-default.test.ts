import { test } from "bun:test";
import { strict as assert } from "node:assert";
import { access, cp, mkdir, mkdtemp, readFile, readdir, rm, rmdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createBufferedRendererIO } from "@lando/renderer/io";
import { StateStoreError } from "@lando/sdk/errors";
import {
  InteractionService,
  type SelectSpec,
  type StateBucketSpec,
  StateStore,
  type StateWrite,
} from "@lando/sdk/services";
import { Effect, Layer, Schema } from "effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import { compiledCommandInputFromArgv } from "../../src/cli/command-input";
import { createSpec } from "../../src/cli/command-specs/templates";
import { templateTrustSpec } from "../../src/cli/commands/template-trust";
import { runCli } from "../../src/cli/index";
import { CliInvocation } from "../../src/runtime/invocation-context";
import { makeLandoRuntime } from "../../src/runtime/layer";

import { openStdioSession } from "../mcp/stdio-session";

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
            confirm: ({ message, default: defaultAnswer }) =>
              Effect.sync(() => {
                assert.equal(defaultAnswer, false);
                assert.ok(
                  message.includes(
                    "Accepting saves approval for future runs with this exact source revision, destination, and file plan.",
                  ),
                );
                assert.ok(message.includes(join(root, destination)));
                assert.ok(message.includes(commit));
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
    assert.deepEqual((await run(0, "templates:trust")).result.receipts, []);
    const accepted = await pick("picker-approved", true);
    assert.equal(accepted._tag, "Success");
    assert.ok("status" in accepted.success && accepted.success.status === "created");
    assert.equal(accepted.success.source.kind, "index");
    for (const file of ["README.md", "index.html", "styles.css"])
      assert.deepEqual(
        await readFile(join(root, "picker-approved", file)),
        await readFile(join(templateRoot, "files", file)),
      );

    const { receipts } = (await run(0, "templates:trust")).result;
    assert.equal(receipts.length, 1);
    await rm(join(root, "picker-approved"), { recursive: true });
    const mcpTarget = "mcp-approved";
    const nativeCreate = await run(0, "create", input, mcpTarget, "--trust");
    assert.equal(nativeCreate.result.consent, "trust");
    assert.equal(nativeCreate.result.source.kind, "git");
    assert.equal(nativeCreate.result.source.commit, commit);
    const allReceipts = (await run(0, "templates:trust")).result.receipts;
    assert.equal(allReceipts.length, 2);
    const mcpReceipt = allReceipts.find(({ id }: { id: string }) => id !== receipts[0].id);
    assert.ok(mcpReceipt);
    await rm(join(root, mcpTarget), { recursive: true });
    const nativeReuse = await run(0, "create", input, mcpTarget);
    assert.equal(nativeReuse.result.consent, "stored");
    assert.deepEqual(nativeReuse.result.files, nativeCreate.result.files);
    await rm(join(root, mcpTarget), { recursive: true });

    const receiptFile = join(env.LANDO_USER_CONF_ROOT, "template-consents.json");
    const beforeMcp = await readFile(receiptFile, "utf8");
    const mcpCache = join(root, "mcp-cache");
    const session = openStdioSession({
      command: [process.execPath, resolve(import.meta.dir, "../../bin/lando.ts"), "mcp"],
      cwd: root,
      env: { ...env, LANDO_USER_CACHE_ROOT: mcpCache },
    });
    try {
      const initialized = await session.initialize();
      assert.ok(initialized.result);
      const discovery = await session.request("tools/list");
      const toolNames = Schema.decodeUnknownSync(
        Schema.Struct({
          result: Schema.Struct({ tools: Schema.Array(Schema.Struct({ name: Schema.String })) }),
        }),
      )(discovery).result.tools.map(({ name }) => name);
      assert.ok(toolNames.includes("meta:templates:list"));
      assert.ok(!toolNames.includes("apps:create"));
      assert.ok(!toolNames.includes("meta:templates:trust"));
      for (const trust of [false, true]) {
        const refused = await session.request("tools/call", {
          name: "apps:create",
          arguments: { args: { template: input, destination: mcpTarget }, flags: { trust } },
        });
        assert.ok(
          refused.error || (refused.result as { isError?: boolean })?.isError,
          JSON.stringify(refused),
        );
        assert.ok(!JSON.stringify(refused).includes(mcpReceipt.id));
        assert.ok(!JSON.stringify(refused).includes(mcpReceipt.runnableDigest));
        await assert.rejects(access(join(root, mcpTarget)), { code: "ENOENT" });
      }
      const revokeDenied = await session.request("tools/call", {
        name: "meta:templates:trust",
        arguments: { flags: { revoke: mcpReceipt.id } },
      });
      assert.ok(revokeDenied.error || (revokeDenied.result as { isError?: boolean })?.isError);
      for (const message of [discovery, revokeDenied]) {
        assert.ok(!JSON.stringify(message).includes(mcpReceipt.id));
        assert.ok(!JSON.stringify(message).includes(mcpReceipt.runnableDigest));
      }
      assert.equal(await readFile(receiptFile, "utf8"), beforeMcp);
      await assert.rejects(access(join(mcpCache, "sources")), { code: "ENOENT" });
      const finished = await session.finish();
      assert.equal(finished.exit, 0, finished.stderr);
    } finally {
      session.child.kill();
      await session.child.exited;
    }
    assert.deepEqual((await run(0, "templates:trust")).result.receipts, allReceipts);
    assert.equal((await run(0, "templates:trust", "--revoke", mcpReceipt.id)).result.revoked, true);
    const originalReceipt = await readFile(receiptFile, "utf8");
    const { hostIo: _trustHost, ...embeddedTrust } = compiledCommandInputFromArgv("meta:templates:trust", [
      "--revoke",
      receipts[0].id,
    ]);
    const managementDenied = await Effect.runPromise(
      templateTrustSpec
        .run(embeddedTrust)
        .pipe(
          Effect.provide(makeLandoRuntime({ bootstrap: "minimal" }) as Layer.Layer<unknown, unknown>),
          Effect.result,
        ),
    );
    assert.equal(managementDenied._tag, "Failure");
    assert.equal((managementDenied.failure as { _tag: string })._tag, "ExecutionCapabilityUnavailableError");
    assert.equal(await readFile(receiptFile, "utf8"), originalReceipt);
    const { hostIo: _hostIo, ...embedded } = compiledCommandInputFromArgv("apps:create", [
      "index:static-site",
      "picker-approved",
      "--trust",
    ]);
    const unsupported = await Effect.runPromise(
      createSpec
        .run(embedded)
        .pipe(
          Effect.provide(makeLandoRuntime({ bootstrap: "minimal" }) as Layer.Layer<unknown, unknown>),
          Effect.result,
        ),
    );
    assert.equal(unsupported._tag, "Failure");
    assert.equal((unsupported.failure as { reason: string }).reason, "caller-not-authorized");
    await assert.rejects(access(join(root, "picker-approved")), { code: "ENOENT" });
    assert.equal((await run(0, "create", "index:static-site", "picker-approved")).result.consent, "stored");

    await rm(join(root, "picker-approved"), { recursive: true });
    const otherDestination = await run(1, "create", "index:static-site", "unapproved-scope");
    assert.equal(otherDestination.error.reason, "consent-required");
    await assert.rejects(access(join(root, "unapproved-scope")), { code: "ENOENT" });
    git(
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.invalid",
      "commit",
      "--allow-empty",
      "-qm",
      "Different exact revision",
    );
    const changedRow = JSON.parse(document);
    changedRow.entries[0].locator.commit = git("rev-parse", "HEAD");
    await run(
      0,
      "create",
      `${Bun.pathToFileURL(source).href}@${changedRow.entries[0].locator.commit}#starters/static-site`,
      "--describe",
    );
    responseText = JSON.stringify(changedRow);
    const changed = await run(1, "create", "index:static-site", "picker-approved");
    assert.equal(changed.error.reason, "consent-required", JSON.stringify(changed.error));
    await assert.rejects(access(join(root, "picker-approved")), { code: "ENOENT" });
    responseText = document;
    const mismatched = JSON.parse(originalReceipt);
    mismatched.data[0].runnableDigest = "0".repeat(64);
    await Bun.write(receiptFile, JSON.stringify(mismatched));
    const wrongDigest = await run(1, "create", "index:static-site", "picker-approved");
    assert.equal(wrongDigest.error.reason, "consent-required");
    await assert.rejects(access(join(root, "picker-approved")), { code: "ENOENT" });
    assert.deepEqual((await run(0, "templates:trust")).result.receipts, mismatched.data);
    const revoked = await run(0, "templates:trust", "--revoke", receipts[0].id);
    assert.equal(revoked.result.revoked, true);
    assert.deepEqual(revoked.result.receipts, []);
    const afterRevoke = await run(1, "create", "index:static-site", "picker-approved");
    assert.equal(afterRevoke.error.reason, "consent-required");
    await assert.rejects(access(join(root, "picker-approved")), { code: "ENOENT" });

    const runWithReceiptFault = (
      destination: string,
      fault: "read" | "write" | "publish",
      ...approvalFlags: string[]
    ) =>
      Effect.runPromise(
        createSpec
          .run(
            compiledCommandInputFromArgv("apps:create", [
              input,
              destination,
              ...approvalFlags,
              "--no-interactive",
            ]),
          )
          .pipe(
            Effect.updateService(StateStore, (store) => ({
              ...store,
              open: <A, I>(spec: StateBucketSpec<A, I>) =>
                store.open(spec).pipe(
                  Effect.map((bucket) => {
                    if (spec.key !== "template-consents.json") return bucket;
                    if (fault === "read")
                      return {
                        ...bucket,
                        get: Effect.fail(
                          new StateStoreError({
                            reason: "io",
                            operation: "get",
                            remediation: "Retry after restoring the fixture receipt store.",
                          }),
                        ),
                      };
                    if (fault === "write")
                      return {
                        ...bucket,
                        mutate: () =>
                          Effect.fail(
                            new StateStoreError({
                              reason: "io",
                              operation: "mutate",
                              remediation: "Retry after restoring the fixture receipt store.",
                            }),
                          ),
                      };
                    return {
                      ...bucket,
                      mutate: <B, E>(update: (current: A | null) => Effect.Effect<StateWrite<A, B>, E>) =>
                        bucket
                          .mutate(update)
                          .pipe(Effect.tap(() => Effect.promise(() => mkdir(join(root, destination))))),
                    };
                  }),
                ),
            })),
            Effect.provide(makeLandoRuntime({ bootstrap: "minimal" }) as Layer.Layer<unknown, unknown>),
            Effect.provideService(CliInvocation, {
              cwd: root,
              env,
              io: createBufferedRendererIO(),
              setExitCode: () => undefined,
            }),
            Effect.result,
          ),
      );

    const failedWrite = await runWithReceiptFault("failed-receipt", "write", "--trust", "--yes");
    assert.equal(failedWrite._tag, "Failure");
    assert.equal((failedWrite.failure as { _tag: string })._tag, "StateStoreError");
    await assert.rejects(access(join(root, "failed-receipt")), { code: "ENOENT" });
    assert.deepEqual((await run(0, "templates:trust")).result.receipts, []);
    assert.equal((await run(1, "create", input, "failed-receipt")).error.reason, "consent-required");

    // A new empty leaf appears after the receipt commits. Publication must refuse the changed target.
    const failedPublication = await runWithReceiptFault("failed-publication", "publish", "--trust");
    assert.equal(failedPublication._tag, "Failure");
    assert.equal((failedPublication.failure as { _tag: string })._tag, "TemplateTargetError");
    assert.deepEqual(await readdir(join(root, "failed-publication")), []);
    const persisted = (await run(0, "templates:trust")).result.receipts;
    assert.equal(persisted.length, 1);
    await rmdir(join(root, "failed-publication"));
    const retry = await run(0, "create", input, "failed-publication");
    assert.equal(retry.result.consent, "stored");
    assert.deepEqual(retry.result.files, nativeCreate.result.files);
    assert.deepEqual((await run(0, "templates:trust")).result.receipts, persisted);

    const failedRead = await runWithReceiptFault("failed-read", "read");
    assert.equal(failedRead._tag, "Failure");
    assert.equal((failedRead.failure as { _tag: string })._tag, "StateStoreError");
    await assert.rejects(access(join(root, "failed-read")), { code: "ENOENT" });
    const oneTime = await runWithReceiptFault("one-time", "read", "--yes");
    assert.equal(oneTime._tag, "Success");
    assert.ok("consent" in oneTime.success);
    assert.equal(oneTime.success.consent, "yes");
    assert.deepEqual((await run(0, "templates:trust")).result.receipts, persisted);
    await rm(join(root, "one-time"), { recursive: true });
    assert.equal((await run(1, "create", input, "one-time")).error.reason, "consent-required");

    await rm(join(root, "failed-publication"), { recursive: true });
    const exactReceiptWithYes = await run(0, "create", input, "failed-publication", "--yes");
    assert.equal(exactReceiptWithYes.result.consent, "yes");
    assert.deepEqual((await run(0, "templates:trust")).result.receipts, persisted);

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
