import { strict as assert } from "node:assert";
import { access, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createBufferedRendererIO } from "@lando/renderer/io";
import { Effect, Layer } from "effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import { runCli } from "../../../src/cli/index";

const canonical = "https://raw.githubusercontent.com/lando/v4-preview/main/source-index.json";
const input = process.argv.at(-2);
const index = process.argv.at(-1);
if (input === undefined || index === undefined)
  throw new Error("Pass the local pinned source and index file.");
const document = await readFile(index, "utf8");
let responseText = document;
const root = await mkdtemp(join(tmpdir(), "lando-default-index-"));
const env = {
  PATH: process.env.PATH,
  LANDO_PROVIDER: "no-such-provider",
  LANDO_USER_CONF_ROOT: join(root, "conf"),
  LANDO_USER_CACHE_ROOT: join(root, "cache"),
  LANDO_USER_DATA_ROOT: join(root, "data"),
};
let offline = false;
let indexRequests = 0;
const client = HttpClient.make((request, url) => {
  if (url.href !== canonical) return Effect.die(new Error("Unexpected HTTP request"));
  indexRequests++;
  if (offline)
    return Effect.fail(
      new HttpClientError.HttpClientError({
        reason: new HttpClientError.TransportError({ request, cause: "Fixture offline" }),
      }),
    );
  return Effect.succeed(HttpClientResponse.fromWeb(request, new Response(responseText)));
});

const run = async (code: number, ...argv: string[]) => {
  const io = createBufferedRendererIO({ stdin: "" });
  let exit = 0;
  await runCli({
    argv: [...argv, "--format=json"],
    rootUrl: new URL("../../../bin/lando.ts", import.meta.url).href,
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

try {
  await run(0, "create", input, "--describe");
  assert.equal(indexRequests, 0);
  const catalog = await run(0, "templates");
  assert.equal(catalog.result.templates.filter(({ id }: { id: string }) => id === "static-site").length, 1);
  const bundled = await run(0, "create", "hugo", "--describe");
  assert.equal(bundled.result.id, "hugo");
  assert.equal(indexRequests, 1);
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
  offline = true;
  await run(0, "create", "static-site", "offline", "--yes");
  for (const file of ["README.md", "index.html", "styles.css"])
    assert.deepEqual(await readFile(join(root, "online", file)), await readFile(join(root, "offline", file)));
  const plugin = join(root, "plugin");
  await Bun.write(
    join(plugin, "package.json"),
    JSON.stringify({
      landoPlugin: {
        name: "fixture-plugin",
        version: "1.0.0",
        api: 4,
        entry: "entry.ts",
        contributes: { templates: [{ id: "static-site", path: "starter", summary: "Fixture" }] },
      },
    }),
  );
  await Bun.write(join(plugin, "entry.ts"), "throw new Error('Plugin code must stay inert');");
  await Bun.write(
    join(plugin, "starter/template.yml"),
    "id: static-site\ntitle: Fixture starter\ndescription: Local data contribution\nversion: 1.0.0\n",
  );
  await Bun.write(join(plugin, "starter/files/README.md"), "Inert plugin template\n");
  await Bun.write(
    join(env.LANDO_USER_DATA_ROOT, "plugins/registry.json"),
    JSON.stringify({
      "fixture-plugin": { name: "fixture-plugin", version: "1.0.0", path: plugin },
    }),
  );
  const beforePlugin = indexRequests;
  const pluginPreview = await run(0, "create", "static-site", "--describe");
  assert.equal(pluginPreview.result.source.kind, "plugin");
  assert.equal(indexRequests, beforePlugin);
  const explicit = await run(0, "create", "index:static-site", "--describe");
  assert.equal(explicit.result.source.kind, "index");
  console.log(
    `PASS: ${indexRequests} requests to ${canonical}; bundled precedence, pre-write refusal, read-only discovery and offline parity.`,
  );
} finally {
  await rm(root, { recursive: true, force: true });
}
