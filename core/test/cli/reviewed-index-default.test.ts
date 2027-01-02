import { test } from "bun:test";
import { strict as assert } from "node:assert";
import {
  access,
  cp,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  rmdir,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { grantTemplateConsent } from "@lando/engine/templates/consent-receipts";
import { CaPemLoadError } from "@lando/http-client/network-trust";
import { makeLandoPaths } from "@lando/paths";
import { createBufferedRendererIO } from "@lando/renderer/io";
import { makePlainRenderer } from "@lando/renderer/runtime";
import { canonicalJson, sha256Hex } from "@lando/sdk/digest";
import {
  HttpTrustError,
  StateStoreError,
  TemplateConsentRequiredError,
  TemplateSourceError,
} from "@lando/sdk/errors";
import {
  EventService,
  InteractionService,
  type LandoEvent,
  Renderer,
  type SelectSpec,
  type StateBucketSpec,
  type StateMutation,
  StateStore,
} from "@lando/sdk/services";
import { layerAt } from "@lando/state-store";
import { type TelemetryRecord, TelemetrySinks, layer as telemetryLayer } from "@lando/telemetry/service";
import { Effect, Layer, Schema } from "effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import { compiledCommandInputFromArgv } from "../../src/cli/command-input";
import { templateTrustSpec } from "../../src/cli/command-specs/template-trust";
import { createSpec } from "../../src/cli/command-specs/templates";
import { runCli } from "../../src/cli/index";
import { CliInvocation } from "../../src/runtime/invocation-context";
import { makeLandoRuntime } from "../../src/runtime/layer";

import { makeTestEventService } from "../../src/testing/test-runtime-events";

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
    let offlineCause: unknown = new Error("synthetic-index-raw-cause");
    let indexRequests = 0;
    const client = HttpClient.make((request, url) => {
      if (url.href.startsWith("https://fixture.invalid/missing.git"))
        return Effect.succeed(HttpClientResponse.fromWeb(request, new Response("missing", { status: 404 })));
      if (![canonical, customUrl, globalUrl, "https://unused.fixture.invalid/index.json"].includes(url.href))
        return Effect.die(new Error("Unexpected HTTP request"));
      lastIndexUrl = url.href;
      indexRequests++;
      if (offline)
        return Effect.fail(
          new HttpClientError.HttpClientError({
            reason: new HttpClientError.TransportError({ request, cause: offlineCause }),
          }),
        );
      return Effect.succeed(
        HttpClientResponse.fromWeb(request, new Response(responseText, { status: responseStatus })),
      );
    });

    const events: LandoEvent[] = [];
    const completionRecords: TelemetryRecord[] = [];
    const telemetry = telemetryLayer(true).pipe(
      Layer.provide(
        Layer.succeed(TelemetrySinks, [
          {
            id: "capture",
            record: (event, data) =>
              Effect.sync(() => {
                if (event === "template-completion") completionRecords.push({ event, data });
              }),
          },
        ]),
      ),
    );
    const assertLifecycle = (expected: readonly object[]) =>
      assert.deepEqual(
        events
          .filter((event) => "scope" in event && event.scope === "template")
          .map(({ timestamp: _timestamp, ...event }) => event),
        expected,
      );
    const acquisition = { _tag: "pre-template-acquire", scope: "template", sourceKind: "index" };
    const acquired = { ...acquisition, _tag: "post-template-acquire", outcome: "success" };
    const run = async (code: number, ...argv: string[]) => {
      events.length = 0;
      completionRecords.length = 0;
      const io = createBufferedRendererIO({ stdin: "" });
      let exit = 0;
      await runCli({
        argv: [...argv, "--format=json"],
        rootUrl: new URL("../../bin/lando.ts", import.meta.url).href,
        context: {
          cwd: root,
          env,
          io,
          serviceLayers: [
            Layer.succeed(HttpClient.HttpClient, client),
            Layer.succeed(EventService, makeTestEventService(events)),
            telemetry,
          ],
          setExitCode: (value) => {
            exit = value;
          },
        },
      });
      assert.equal(exit, code, io.stdout() + io.stderr());
      return JSON.parse(io.stdout());
    };

    const directStart = { ...acquisition, sourceKind: "git" };
    const directEnd = { ...acquired, sourceKind: "git" };
    await run(0, "create", input, "direct-approved", "--yes");
    assert.deepEqual(completionRecords, [
      { event: "template-completion", data: { sourceKind: "git", stepKinds: ["files"], outcome: "success" } },
    ]);
    assertLifecycle([
      directStart,
      directEnd,
      { ...directStart, _tag: "pre-template-run" },
      { ...directEnd, _tag: "post-template-run" },
    ]);
    for (const file of ["README.md", "index.html", "styles.css"]) {
      assert.deepEqual(
        await readFile(join(root, "direct-approved", file)),
        await readFile(join(templateRoot, "files", file)),
      );
    }
    const assertConsentRefusal = (error: unknown, locator: string, destination: string) => {
      const refusal = Schema.decodeUnknownSync(TemplateConsentRequiredError)(error);
      assert.equal(refusal.reason, "consent-required");
      assert.deepEqual(refusal.trustReasons, []);
      // The remediation repeats none of the caller's inputs.
      assert.equal(refusal.remediation.includes(locator), false);
      assert.equal(refusal.remediation.includes(destination), false);
    };
    const directDenied = await run(1, "create", input, "direct-denied");
    assert.deepEqual(completionRecords, []);
    assertConsentRefusal(directDenied.error, input, "direct-denied");
    assertLifecycle([directStart, directEnd]);
    await assert.rejects(access(join(root, "direct-denied")), { code: "ENOENT" });
    await run(1, "create", input.replace("#starters/static-site", "#missing"), "direct-missing", "--yes");
    assertLifecycle([directStart, { ...directEnd, outcome: "failure" }]);
    await assert.rejects(access(join(root, "direct-missing")), { code: "ENOENT" });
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
    const unreachable = JSON.parse(document);
    unreachable.entries.push({
      ...unreachable.entries[0],
      name: "unreachable",
      locator: {
        kind: "git",
        url: "https://fixture.invalid/missing.git",
        commit: "1".repeat(40),
        subdir: "site",
      },
    });
    responseText = JSON.stringify(unreachable);
    const materializeFailed = await run(1, "create", "index:unreachable", "missing-repo", "--describe");
    responseText = document;
    assert.equal(materializeFailed.error._tag, "TemplateSourceError");
    assert.equal(Schema.decodeUnknownSync(TemplateSourceError)(materializeFailed.error).kind, "not-found");
    assert.doesNotMatch(materializeFailed.error.remediation, /fixture-credential/u);
    await assert.rejects(access(join(root, "missing-repo")), { code: "ENOENT" });
    responseText = "{";
    const malformed = await run(1, "create", "index:static-site", "--describe");
    assert.equal(malformed.error._tag, "SourceIndexDecodeError");
    assert.equal(malformed.error.kind, "invalid-json");
    responseText = document;
    for (const [name, suggestion] of [
      ["static-ste", "Did you mean index:static-site?"],
      ["rails", "Did you mean rails?"],
    ] as const) {
      const absent = await run(1, "create", `index:${name}`, "--describe");
      assert.equal(absent.error.kind, "index-missing");
      assert.ok(absent.error.message.includes(`"${name}"`));
      assert.ok(absent.error.remediation.includes(suggestion), absent.error.remediation);
    }
    // A list still offers bundled templates when the index is unusable, unless the user named that index.
    for (const [status, text, context] of [
      [404, document, { kind: "index-response", reason: "http-status" }],
      [200, "{", { kind: "invalid-json" }],
    ] as const) {
      responseStatus = status;
      responseText = text;
      const degraded = await run(0, "templates");
      const ids = degraded.result.templates.map(({ id }: { id: string }) => id);
      assert.ok(ids.includes("hugo"));
      assert.ok(!ids.includes("index:static-site"));
      assert.equal(degraded.warnings.length, 1);
      assert.equal(degraded.warnings[0].code, "LANDO_TEMPLATE_INDEX_UNAVAILABLE");
      assert.deepEqual(degraded.warnings[0].context, context);
    }
    assert.equal((await run(1, "templates", "--index-url", customUrl)).error.kind, "invalid-json");
    responseStatus = 200;
    indexRequests = 0;
    responseText = document;
    const catalog = await run(0, "templates");
    assert.deepEqual(Object.keys(catalog.result), ["templates"]);
    assert.equal(
      catalog.result.templates.filter(({ id }: { id: string }) => id === "index:static-site").length,
      1,
    );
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
          ({ id }: { id: string }) => id === "index:static-site",
        ).length,
        1,
      );
    }
    const bundled = await run(0, "create", "hugo", "--describe");
    assert.equal(bundled.result.template.id, "hugo");
    assert.equal(indexRequests, 4);
    const denied = await run(1, "create", "index:static-site", "denied");
    assert.deepEqual(completionRecords, []);
    assertLifecycle([acquisition, acquired]);
    assertConsentRefusal(denied.error, "index:static-site", "denied");
    await assert.rejects(access(join(root, "denied")), { code: "ENOENT" });
    const wrong = JSON.parse(document);
    wrong.entries[0].runnableDigest = "a".repeat(64);
    responseText = JSON.stringify(wrong);
    const mismatch = await run(1, "create", "index:static-site", "mismatch", "--trust");
    assertLifecycle([acquisition, { ...acquired, outcome: "failure" }]);
    assert.equal(mismatch.error.kind, "index-mismatch");
    await assert.rejects(access(join(root, "mismatch")), { code: "ENOENT" });
    responseText = document;
    const described = await run(0, "templates:describe", "index:static-site");
    assert.equal(described.result.source.kind, "index");
    const applied = await run(0, "create", "index:static-site", "online", "--yes");
    assert.deepEqual(completionRecords, [
      {
        event: "template-completion",
        data: { sourceKind: "index", stepKinds: ["files"], outcome: "success" },
      },
    ]);
    assertLifecycle([
      acquisition,
      acquired,
      { ...acquisition, _tag: "pre-template-run" },
      { ...acquired, _tag: "post-template-run" },
    ]);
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
    await run(0, "create", "index:static-site", "offline", "--yes");
    for (const file of ["README.md", "index.html", "styles.css"]) {
      const expected = await readFile(join(templateRoot, "files", file));
      assert.deepEqual(await readFile(join(root, "online", file)), expected);
      assert.deepEqual(await readFile(join(root, "offline", file)), expected);
    }
    // A cached copy answers quietly unless the user has something to fix, and can't say a name is missing.
    const trustFailure = new HttpTrustError({
      kind: "missing-custom-ca",
      message: "Could not read /fixture/synthetic-index-ca.pem.",
      remediation: "Inspect /fixture/synthetic-index-ca.pem.",
      cause: new CaPemLoadError({
        path: "/fixture/synthetic-index-ca.pem",
        message: "Could not read the fixture CA.",
        remediation: "Check the configured CA file.",
      }),
      urlOrigin: new URL(canonical).origin,
    });
    for (const [cause, reason, warned] of [
      [offlineCause, "transport", []],
      [trustFailure, "trust", ["LANDO_TEMPLATE_INDEX_UNAVAILABLE"]],
    ] as const) {
      offlineCause = cause;
      const listed = await run(0, "templates");
      assert.ok(listed.result.templates.some(({ id }: { id: string }) => id === "index:static-site"));
      assert.deepEqual(
        listed.warnings.map(({ code }: { code: string }) => code),
        warned,
      );
      assert.doesNotMatch(JSON.stringify(listed), /synthetic-index-ca|synthetic-index-raw-cause/u);
      if (reason === "trust")
        assert.match(listed.warnings[0].message, /configured CA certificate could not be loaded/u);
      const { error } = await run(1, "create", "index:newer", "--describe");
      assert.doesNotMatch(JSON.stringify(error), /synthetic-index-ca|synthetic-index-raw-cause/u);
      assert.equal(error.kind, "index-unavailable");
      assert.equal(error.reason, reason);
      assert.ok(error.message.includes('"newer"'), error.message);
    }
    offline = false;
    await writeFile(join(root, "invalid-answers.json"), '{"name":42}');
    for (const [kind, locator] of [
      ["direct", input],
      ["index", "index:static-site"],
    ] as const) {
      const destination = `metadata-${kind}`;
      const command = ["create", locator, destination];
      const metadata = await run(0, ...command, "--describe");
      for (const file of ["missing-answers.json", "invalid-answers.json"]) {
        assert.deepEqual(await run(0, ...command, "--describe", "--answers", file), metadata);
        for (const mode of ["--dry-run", "--trust"]) {
          const refused = await run(1, ...command, mode, "--answers", file);
          assert.equal(refused.error.message, "Expected a JSON file of string answers.");
          assertLifecycle([]);
        }
      }
      const inline = await run(2, ...command, "--describe", "--answer", "malformed");
      assert.equal(inline.error.message, "Invalid or duplicate template answer.");
      assertLifecycle([]);
      const extraDestination = `${destination}-extra`;
      const excess = await run(1, ...command, extraDestination, "--describe");
      assert.equal(excess.error.message, "Expected only one destination.");
      await assert.rejects(access(join(root, extraDestination)), { code: "ENOENT" });
      for (const mode of ["--dry-run", "--trust"]) {
        const precedence = await run(
          2,
          ...command,
          extraDestination,
          mode,
          "--answer",
          "malformed",
          "--answers",
          "missing-answers.json",
        );
        assert.equal(precedence.error.message, "Invalid or duplicate template answer.");
        assertLifecycle([]);
      }
      await assert.rejects(access(join(root, destination)), { code: "ENOENT" });
    }
    await assert.rejects(access(join(env.LANDO_USER_CONF_ROOT, "template-consents.json")), {
      code: "ENOENT",
    });
    // A preview reports the approval a run would need without reading saved approvals.
    const consents = join(env.LANDO_USER_CONF_ROOT, "template-consents.json");
    await mkdir(env.LANDO_USER_CONF_ROOT, { recursive: true });
    await writeFile(consents, "{}", { mode: 0o000 });
    const unreadable = await run(0, "create", "index:static-site", "unreadable-consents", "--dry-run");
    assert.equal(unreadable.result.status, "planned");
    assert.equal(unreadable.result.approval.requirement, "consent");
    await rm(consents);
    await assert.rejects(access(join(root, "unreadable-consents")), { code: "ENOENT" });
    const pick = async (destination: string, choice: "cancel" | "trust") => {
      const io = createBufferedRendererIO();
      const prompts: string[] = [];
      const result = await Effect.runPromise(
        createSpec.run(compiledCommandInputFromArgv("apps:create", [])).pipe(
          Effect.updateService(InteractionService, (service) => ({
            ...service,
            isInteractive: Effect.succeed(true),
            select: <A extends string | number | boolean>(spec: SelectSpec<A>) =>
              Effect.sync(() => {
                if (spec.name === "template") {
                  const selected = spec.choices
                    .map((item) => (typeof item === "object" ? item.value : item))
                    .find((value) => value === "index:static-site");
                  assert.ok(selected, "The actual reviewed index choice is offered");
                  prompts.push("template");
                  return selected;
                }
                assert.equal(spec.name, "consent");
                assert.equal(spec.default, "cancel");
                assert.equal(spec.message.includes("README.md"), false);
                assert.ok(io.stderr().includes("Template approval"));
                assert.ok(io.stderr().includes("Static website (static-site@1.0.0)"));
                assert.ok(io.stderr().includes(join(root, destination)));
                assert.ok(io.stderr().includes(commit));
                assert.ok(io.stderr().includes("Files (3)"));
                for (const file of ["README.md", "index.html", "styles.css"]) {
                  assert.ok(io.stderr().includes(`  ${file}`));
                }
                const selected = spec.choices
                  .map((item) => (typeof item === "object" ? item.value : item))
                  .find((value) => value === choice);
                if (selected === undefined) throw new Error("Expected consent choice");
                prompts.push("consent");
                return selected;
              }),
            prompt: (spec) =>
              Effect.sync(() => {
                assert.equal(spec.name, "destination");
                prompts.push("destination");
                return destination;
              }),
          })),
          Effect.provideService(HttpClient.HttpClient, client),
          Effect.provideService(Renderer, makePlainRenderer(io)),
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
    const declined = await pick("picker-denied", "cancel");
    assert.equal(declined._tag, "Failure");
    const refusal = Schema.decodeUnknownSync(TemplateConsentRequiredError)(declined.failure);
    assert.equal(refusal.reason, "declined");
    assert.equal(refusal.remediation.includes("picker-denied"), false);
    await assert.rejects(access(join(root, "picker-denied")), { code: "ENOENT" });
    assert.deepEqual((await run(0, "templates:trust")).result.receipts, []);
    const accepted = await pick("picker-approved", "trust");
    assert.equal(accepted._tag, "Success");
    assert.ok("status" in accepted.success && accepted.success.status === "created");
    assert.equal(accepted.success.source.kind, "index");
    assert.equal(accepted.success.consent, "trust");
    for (const file of ["README.md", "index.html", "styles.css"])
      assert.deepEqual(
        await readFile(join(root, "picker-approved", file)),
        await readFile(join(templateRoot, "files", file)),
      );

    const { receipts } = (await run(0, "templates:trust")).result;
    assert.equal(receipts.length, 1);
    assert.equal(receipts[0].kind, "files-only-source");
    assert.equal(receipts[0].provenance, "index");
    assert.equal(receipts[0].locator, `${row.entries[0].locator.url}#${row.entries[0].locator.subdir}`);
    assert.equal(receipts[0].revision, commit);
    assert.equal(receipts[0].mode, "new");
    assert.equal("destination" in receipts[0], false);
    assert.match(receipts[0].sourceFilesDigest, /^[a-f0-9]{64}$/);
    assert.equal(receipts[0].runnableDigest, row.entries[0].runnableDigest);
    await rm(join(root, "picker-approved"), { recursive: true });

    const receiptFile = join(env.LANDO_USER_CONF_ROOT, "template-consents.json");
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
    assert.equal((managementDenied.failure as { _tag: string })._tag, "NotImplementedError");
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

    // Reviewed-index replay uses the interactive approval saved above, while a newer indexed revision asks again.
    assert.equal((await run(0, "create", "index:static-site", "picker-approved")).result.consent, "stored");
    await rm(join(root, "picker-approved"), { recursive: true });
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
    assert.equal(
      (await run(0, "templates:trust", "revoke", receipts[0].id.slice(0, 8))).result.revoked,
      true,
    );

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
                      mutate: <B, E>(update: (current: A | null) => Effect.Effect<StateMutation<A, B>, E>) =>
                        bucket
                          .mutate(update)
                          .pipe(Effect.tap(() => Effect.promise(() => mkdir(join(root, destination))))),
                    };
                  }),
                ),
            })),
            Effect.provideService(EventService, makeTestEventService(events)),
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

    events.length = 0;
    const failedWrite = await runWithReceiptFault("failed-receipt", "write", "--trust", "--yes");
    assertLifecycle([directStart, directEnd]);
    assert.equal(failedWrite._tag, "Failure");
    assert.equal((failedWrite.failure as { _tag: string })._tag, "StateStoreError");
    await assert.rejects(access(join(root, "failed-receipt")), { code: "ENOENT" });
    assert.deepEqual((await run(0, "templates:trust")).result.receipts, []);

    // A new empty leaf appears after the receipt commits. Publication must refuse the changed target.
    events.length = 0;
    const failedPublication = await runWithReceiptFault("failed-publication", "publish", "--trust");
    assertLifecycle([
      directStart,
      directEnd,
      { ...directStart, _tag: "pre-template-run" },
      { ...directEnd, _tag: "post-template-run", outcome: "failure" },
    ]);
    assert.equal(failedPublication._tag, "Failure");
    assert.equal((failedPublication.failure as { _tag: string })._tag, "TemplateTargetError");
    assert.deepEqual(await readdir(join(root, "failed-publication")), []);
    const persisted = (await run(0, "templates:trust")).result.receipts;
    assert.equal(persisted.length, 1);
    await rmdir(join(root, "failed-publication"));
    const retry = await run(0, "create", input, "failed-publication");
    assert.equal(retry.result.consent, "stored");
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
    await rm(join(root, "failed-publication"), { recursive: true });

    // The receipt saved above is for the direct Git source, so the same revision from the index still asks.
    const viaIndex = await run(1, "create", "index:static-site", "index-unapproved");
    assert.equal(viaIndex.error.reason, "consent-required");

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
}, 120_000);

// The receipt ID derivation restated without Lando's helpers:
// SHA-256 of key-sorted compact JSON of ["lando-template-consent", 2, evidence].
const sortedJson = (value: unknown): string => {
  if (Array.isArray(value)) return `[${value.map(sortedJson).join(",")}]`;
  if (value !== null && typeof value === "object")
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${sortedJson((value as Record<string, unknown>)[key])}`)
      .join(",")}}`;
  return JSON.stringify(value);
};
const frozenReceiptId = (evidence: object) => sha256Hex(sortedJson(["lando-template-consent", 2, evidence]));

test("writes and replays a v2 source receipt, while a v1 file does not authorize", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "lando-replay-index-")));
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
          GIT_TERMINAL_PROMPT: "0",
          GIT_AUTHOR_NAME: "Fixture",
          GIT_AUTHOR_EMAIL: "fixture@example.invalid",
          GIT_COMMITTER_NAME: "Fixture",
          GIT_COMMITTER_EMAIL: "fixture@example.invalid",
          GIT_AUTHOR_DATE: "2000-01-01T00:00:00+0000",
          GIT_COMMITTER_DATE: "2000-01-01T00:00:00+0000",
        },
      });
      assert.equal(result.exitCode, 0, result.stderr.toString());
      return result.stdout.toString().trim();
    };
    git("init", "-q", "-b", "main");
    git("add", ".");
    git("commit", "-qm", "Fixture");
    const commit = git("rev-parse", "HEAD");
    assert.equal(commit, "6415522a042a9208fdd2cd0592db79b9a6f76ef4");

    const url = Bun.pathToFileURL(source).href;
    const row = JSON.parse(await readFile(new URL("../../../source-index.json", import.meta.url), "utf8"));
    row.entries[0].locator.commit = commit;
    const locator = `${row.entries[0].locator.url}#starters/static-site`;
    const document = JSON.stringify(row);
    const env = {
      PATH: process.env.PATH,
      LANDO_PROVIDER: "no-such-provider",
      LANDO_USER_CONF_ROOT: join(root, "conf"),
      LANDO_USER_CACHE_ROOT: join(root, "cache"),
      LANDO_USER_DATA_ROOT: join(root, "data"),
    };
    const customUrl = "https://fixture.invalid/index.json";
    const client = HttpClient.make((request, url) => {
      if (![canonical, customUrl].includes(url.href)) return Effect.die(new Error("Unexpected HTTP request"));
      return Effect.succeed(HttpClientResponse.fromWeb(request, new Response(document, { status: 200 })));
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
    const paths = makeLandoPaths({
      userConfRoot: env.LANDO_USER_CONF_ROOT,
      userCacheRoot: env.LANDO_USER_CACHE_ROOT,
      userDataRoot: env.LANDO_USER_DATA_ROOT,
    });
    const sourceFiles = await Promise.all(
      ["README.md", "index.html", "styles.css"].map(async (path) => ({
        path,
        action: "copy" as const,
        digest: sha256Hex(await readFile(join(templateRoot, "files", path))),
      })),
    );
    const evidence = {
      kind: "files-only-source" as const,
      provenance: "index" as const,
      locator,
      revision: commit,
      runnableDigest: "dc6843346cfb77fe677e19af55e1384e51213cdb930703eb44c429ccaa6b7e9b",
      sourceFilesDigest: sha256Hex(
        canonicalJson([
          "lando-template-source-files",
          1,
          [...sourceFiles].sort((left, right) => (left.path < right.path ? -1 : 1)),
        ]),
      ),
      mode: "new" as const,
    };
    const expectedReceipt = { id: frozenReceiptId(evidence), ...evidence };
    await run(0, "create", `${url}@${commit}#starters/static-site`, "--describe");

    const trusted = await run(
      0,
      "create",
      "index:static-site",
      "trusted-site",
      "--trust",
      "--no-interactive",
    );
    assert.equal(trusted.result.consent, "trust");
    assert.deepEqual((await run(0, "templates:trust")).result.receipts, [expectedReceipt]);
    await rm(join(root, "trusted-site"), { recursive: true });

    // A saved source receipt covers any new destination at the same source revision.
    const replay = await run(0, "create", "index:static-site", "replay-site", "--no-interactive");
    assert.equal(replay.result.consent, "stored");
    assert.equal(replay.result.source.kind, "index");
    for (const file of ["README.md", "index.html", "styles.css"]) {
      assert.deepEqual(
        await readFile(join(root, "replay-site", file)),
        await readFile(join(templateRoot, "files", file)),
      );
    }
    const another = await run(0, "create", "index:static-site", "another-site", "--no-interactive");
    assert.equal(another.result.consent, "stored");

    // A receipt granted directly through the engine writer replays through the CLI reader.
    await run(0, "templates:trust", "--revoke-all");
    await Effect.runPromise(grantTemplateConsent(evidence).pipe(Effect.provide(layerAt(paths.roots))));
    assert.deepEqual((await run(0, "templates:trust")).result.receipts, [expectedReceipt]);
    const granted = await run(0, "create", "index:static-site", "granted-site", "--no-interactive");
    assert.equal(granted.result.consent, "stored");

    // A v1 receipt file authorizes nothing, stays untouched by listing or --revoke-all, and is rewritten by the next grant.
    const receiptFile = join(env.LANDO_USER_CONF_ROOT, "template-consents.json");
    const legacy = JSON.stringify({
      version: 1,
      writtenBy: "0.0.0",
      data: [
        {
          id: "a".repeat(64),
          locator,
          revision: commit,
          destination: join(root, "legacy-site"),
          runnableDigest: evidence.runnableDigest,
        },
      ],
    });
    await writeFile(receiptFile, legacy);
    const refused = await run(1, "create", "index:static-site", "legacy-site", "--no-interactive");
    assert.equal(refused.error._tag, "TemplateConsentRequiredError");
    assert.equal(refused.error.reason, "consent-required");
    assert.deepEqual((await run(0, "templates:trust")).result.receipts, []);
    assert.deepEqual((await run(0, "templates:trust", "--revoke-all")).result, {
      receipts: [],
      revoked: false,
      revokedCount: 0,
    });
    assert.equal(await readFile(receiptFile, "utf8"), legacy);
    await assert.rejects(access(join(root, "legacy-site")), { code: "ENOENT" });
    const rewritten = await run(
      0,
      "create",
      "index:static-site",
      "legacy-site",
      "--trust",
      "--no-interactive",
    );
    assert.equal(rewritten.result.consent, "trust");
    assert.equal(JSON.parse(await readFile(receiptFile, "utf8")).version, 2);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 120_000);
