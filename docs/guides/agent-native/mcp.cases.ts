import { expect } from "bun:test";
import { join } from "node:path";
import { makeMintingCertificateAuthority } from "@lando/sdk/test";
import { Effect, Redacted, Schema } from "effect";
import type { GuideCase } from "../../../scripts/guides/guide-case.ts";

const decodeFrame = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.JsonObject));
const decodeList = Schema.decodeUnknownSync(
  Schema.Struct({
    tools: Schema.Array(Schema.Struct({ name: Schema.String, inputSchema: Schema.JsonObject })),
  }),
);
const decodeCall = Schema.decodeUnknownSync(
  Schema.Struct({ isError: Schema.Boolean, structuredContent: Schema.JsonObject }),
);
const toolName = "meta:templates:list";
const validateTool = "meta:templates:validate";

const startMcp = Effect.fnUntraced(function* (
  context: Parameters<GuideCase["run"]>[0],
  options?: { readonly timeoutMs?: number },
) {
  const child = yield* context.startCli("lando mcp", { stdin: "pipe" });
  const request = Effect.fnUntraced(function* (id: number, method: string, params: Schema.JsonObject) {
    yield* child.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    const line = yield* child.stdoutLine((text) => decodeFrame(text).id === id, options);
    return decodeFrame(line).result;
  });
  yield* request(1, "initialize", {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "guide", version: "1" },
  });
  yield* child.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
  return { child, request };
});

const serveTemplateIndex = Effect.fnUntraced(function* (testDir: string) {
  const leaf = yield* makeMintingCertificateAuthority().issueCert({ cn: "127.0.0.1", sans: ["127.0.0.1"] });
  const requests = new Set<string>();
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    tls: { cert: leaf.certificate, key: Redacted.value(leaf.privateKey) },
    fetch(request) {
      const { origin, pathname } = new URL(request.url);
      requests.add(pathname);
      if (pathname !== "/index.json") return new Response(null, { status: 404 });
      return Response.json({
        schemaVersion: 1,
        entries: [
          {
            name: "guide-site",
            kind: "template",
            summary: "Reviewed guide site",
            locator: { kind: "git", url: `${origin}/guide.git`, commit: "a".repeat(40) },
            runnableDigest: "b".repeat(64),
          },
        ],
      });
    },
  });
  yield* Effect.addFinalizer(() => Effect.sync(() => server.stop(true)));

  const conf = join(testDir, "host", "config");
  const ca = join(conf, "index-ca.pem");
  yield* Effect.promise(() => Bun.write(ca, leaf.root.certificate));
  yield* Effect.promise(() =>
    Bun.write(
      join(conf, "config.yml"),
      `sources:
  indexUrl: ${server.url.origin}/index.json
tls:
  ca:
    certs: ${JSON.stringify([ca])}
`,
    ),
  );
  return requests;
});

export const cases: readonly GuideCase[] = [
  {
    id: "config-get-selectors",
    reason: "Reject duplicate selectors while keeping single-selector reads and missing-selector failures",
    tags: ["mcp", "config"],
    layer: "scenario",
    run: (context) =>
      Effect.gen(function* () {
        yield* Effect.promise(() =>
          Bun.write(join(context.testDir, ".lando.yml"), "name: mcp-selectors\nx-label: path-value\n"),
        );
        const { child, request } = yield* startMcp(context);
        const name = "app:config:get";
        const call = (id: number, args: Schema.JsonObject) =>
          request(id, "tools/call", { name, arguments: args }).pipe(Effect.map(decodeCall));
        for (const [id, input, key, value] of [
          [2, { args: { key: "name" } }, "name", "mcp-selectors"],
          [3, { flags: { path: "x-label" } }, "x-label", "path-value"],
        ] as const) {
          expect(yield* call(id, input)).toMatchObject({
            isError: false,
            structuredContent: { ok: true, command: name, result: { subcommand: "get", key, value } },
          });
        }
        expect(yield* call(4, {})).toMatchObject({
          isError: true,
          structuredContent: { ok: false, error: { _tag: "LandofileWriteValidationError" } },
        });
        for (const [id, path] of [
          [5, "x-label"],
          [6, "name"],
        ] as const) {
          expect(yield* call(id, { args: { key: "name" }, flags: { path } })).toMatchObject({
            isError: true,
            structuredContent: {
              ok: false,
              error: {
                _tag: "CommandInputValidationError",
                target: name,
                kind: "flag",
                field: "path",
                reason: "conflict",
              },
            },
          });
        }
        yield* child.closeInput;
        expect(yield* child.result).toMatchObject({ exitCode: 0, stderr: "" });
      }),
  },
  {
    id: "list-bundled-templates",
    reason: "Check that MCP and the CLI list the same bundled and reviewed templates offline.",
    tags: ["mcp", "templates"],
    layer: "scenario",
    run: (context) =>
      Effect.gen(function* () {
        const requests = yield* serveTemplateIndex(context.testDir);
        const cli = yield* context.runCli("lando templates --format=json");
        expect(cli.exitCode, `${cli.stdout}\n${cli.stderr}`).toBe(0);
        const expected = decodeFrame(cli.stdout).result;
        expect(expected).toEqual({
          templates: expect.arrayContaining([
            { id: "drupal-module", title: expect.any(String), target: "either" },
            { id: "index:guide-site", title: "Reviewed guide site" },
          ]),
        });

        const child = yield* context.startCli("lando mcp", { stdin: "pipe" });
        const send = (frame: Schema.JsonObject) =>
          child.write(`${JSON.stringify({ jsonrpc: "2.0", ...frame })}\n`);
        const receive = (id: number, options?: { readonly timeoutMs?: number }) =>
          child.stdoutLine((line) => decodeFrame(line).id === id, options).pipe(Effect.map(decodeFrame));
        yield* send({
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: "2025-06-18",
            capabilities: {},
            clientInfo: { name: "guide", version: "1" },
          },
        });
        expect(yield* receive(1)).toMatchObject({ result: { protocolVersion: "2025-06-18" } });
        yield* send({ method: "notifications/initialized" });
        yield* send({ id: 2, method: "tools/list", params: {} });
        const { tools } = decodeList((yield* receive(2)).result);
        const names = tools.map(({ name }) => name);
        expect(names.filter((name) => name.startsWith("meta:templates:"))).toEqual([toolName, validateTool]);
        expect(names).not.toContain("apps:create");
        expect(names).not.toContain("meta:templates:describe");
        const emptyGroup = { type: "object", properties: {}, additionalProperties: false };
        expect(tools.find(({ name }) => name === toolName)?.inputSchema).toMatchObject({
          additionalProperties: false,
          properties: { args: emptyGroup, flags: emptyGroup },
        });

        yield* send({ id: 3, method: "tools/call", params: { name: toolName, arguments: {} } });
        const call = decodeCall((yield* receive(3, { timeoutMs: 60_000 })).result);
        expect(call.isError, JSON.stringify(call.structuredContent)).toBe(false);
        expect(call.structuredContent).toMatchObject({ command: toolName, ok: true });
        expect(call.structuredContent.result).toEqual(expected);
        expect(requests).toEqual(new Set(["/index.json"]));
        yield* child.closeInput;
        expect(yield* child.result).toMatchObject({ exitCode: 0, stderr: "" });
      }),
  },
  {
    id: "lint-another-app",
    reason: "app:config:lint over MCP returns the CLI's violations and skipped checks for the selected app",
    tags: ["mcp", "lint"],
    layer: "scenario",
    run: (context) =>
      Effect.gen(function* () {
        const landofiles = {
          ".": "name: here\nservices:\n  web:\n    type: node:22\n",
          broken:
            "name: broken\nservices:\n  app:\n    type: php:8.3\n    environment:\n      FILE: \"{{ load('./missing.txt') }}\"\n    colour: blue\n",
        };
        yield* Effect.promise(() =>
          Promise.all(
            Object.entries(landofiles).map(([name, text]) =>
              Bun.write(join(context.testDir, name, ".lando.yml"), text),
            ),
          ),
        );
        const cli = yield* context.runCli("lando app:config:lint --format=json", {
          cwd: join(context.testDir, "broken"),
        });
        expect(cli.exitCode, cli.stderr).toBe(1);
        const expected = decodeFrame(cli.stdout);
        expect(expected.result).toMatchObject({
          valid: false,
          violations: expect.arrayContaining([expect.objectContaining({ severity: "error" })]),
          skipped: expect.arrayContaining([expect.objectContaining({ stage: "planning" })]),
        });

        const { child, request } = yield* startMcp(context, { timeoutMs: 60_000 });
        const lint = (id: number, args: Schema.JsonObject) =>
          request(id, "tools/call", { name: "app:config:lint", arguments: args }).pipe(
            Effect.map(decodeCall),
          );
        const broken = yield* lint(2, { appPath: "broken" });
        expect(broken.isError).toBe(false);
        expect(broken.structuredContent).toMatchObject({ command: "app:config:lint", ok: true });
        expect(broken.structuredContent.result).toEqual(expected.result);
        const here = yield* lint(3, {});
        expect(here.structuredContent.result).toMatchObject({ app: "here", valid: true, violations: [] });
        yield* child.closeInput;
        expect(yield* child.result).toMatchObject({ exitCode: 0, stderr: "" });
      }),
  },
];
