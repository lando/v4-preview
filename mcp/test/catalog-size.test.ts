import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { buildCommandResultEnvelope } from "@lando/sdk/command-result";
import { LandofileValidationError } from "@lando/sdk/errors";
import { createRedactor } from "@lando/sdk/secrets";
import Ajv, { type ValidateFunction } from "ajv";
import Ajv2020 from "ajv/dist/2020.js";
import { Effect, Schema } from "effect";

const response = Schema.decodeUnknownSync(
  Schema.Struct({
    id: Schema.Number,
    result: Schema.JsonObject,
  }),
);

const schemaDrafts = [
  ["Draft 7", Ajv],
  ["2020-12", Ajv2020],
] as const;

test("compiles local schema references and rejects unresolved external references", () => {
  const literal = { $ref: "https://fixture.invalid/schema" };
  for (const [draft, Validator] of schemaDrafts) {
    const validate = new Validator({ strict: true }).compile({
      $defs: { literal: { const: literal, enum: [literal], examples: [literal] } },
      $ref: "#/$defs/literal",
    });
    expect(validate(literal), draft).toBe(true);
    expect(validate({ $ref: "different" }), draft).toBe(false);
    expect(() => new Validator({ strict: true }).compile(literal), draft).toThrow(Ajv.MissingRefError);
  }
});

test("keeps the real default tools/list within discovery budgets and accepts doctor envelopes", async () => {
  // Given
  const root = await mkdtemp(join(tmpdir(), "lando-mcp-catalog-"));
  const child = Bun.spawn([process.execPath, "core/bin/lando.ts", "mcp"], {
    cwd: fileURLToPath(new URL("../../", import.meta.url)),
    env: {
      ...process.env,
      LANDO_USER_DATA_ROOT: join(root, "data"),
      LANDO_USER_CONF_ROOT: join(root, "conf"),
      LANDO_USER_CACHE_ROOT: join(root, "cache"),
      LANDO_PROVIDER: "podman",
      LANDO_TEST_PODMAN_SOCKET: join(root, "no-podman.sock"),
      PATH: "/no-such-path",
    },
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  const timeout = setTimeout(() => child.kill("SIGKILL"), 25_000);
  const send = (message: Schema.JsonObject) => child.stdin.write(`${JSON.stringify(message)}\n`);
  let catalog: Schema.JsonObject | undefined;
  let doctor: Schema.JsonObject | undefined;
  const decoder = new TextDecoder();
  let pending = "";
  // When
  try {
    send({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "catalog-budget", version: "1" },
      },
    });
    for await (const chunk of child.stdout) {
      pending += decoder.decode(chunk, { stream: true });
      let newline = pending.indexOf("\n");
      while (newline >= 0) {
        const frame = Schema.decodeUnknownSync(Schema.JsonObject)(JSON.parse(pending.slice(0, newline)));
        pending = pending.slice(newline + 1);
        if (typeof frame.id !== "number") {
          newline = pending.indexOf("\n");
          continue;
        }
        const message = response(frame);
        if (message.id === 1) {
          send({ jsonrpc: "2.0", method: "notifications/initialized" });
          send({ jsonrpc: "2.0", id: 2, method: "tools/list" });
        } else if (message.id === 2) {
          catalog = message.result;
          send({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "meta:doctor" } });
        } else if (message.id === 3) {
          doctor = message.result;
          child.stdin.end();
        }
        newline = pending.indexOf("\n");
      }
    }
    const exit = await child.exited;
    expect(await new Response(child.stderr).text()).toBe("");
    expect(exit).toBe(0);
  } finally {
    clearTimeout(timeout);
    child.kill();
    await child.exited;
    await rm(root, { recursive: true, force: true });
  }
  // Then
  const tools = Schema.decodeUnknownSync(
    Schema.Array(Schema.Struct({ name: Schema.String, outputSchema: Schema.JsonObject })),
  )(catalog?.tools);
  expect(tools).toHaveLength(29);
  expect(tools.map((tool) => tool.name)).toContain("app:checkpoint:create");
  expect(tools.map((tool) => tool.name)).toContain("app:checkpoint:list");
  expect(tools.map((tool) => tool.name)).toContain("app:worktree:list");
  expect(tools.map((tool) => tool.name)).toContain("meta:templates:list");
  expect(tools.map((tool) => tool.name)).toContain("meta:templates:validate");
  expect(tools.map((tool) => tool.name)).not.toContain("meta:templates:describe");
  expect(tools.map((tool) => tool.name)).toContain("app:check");
  expect(tools.map((tool) => tool.name)).toContain("app:config:lint");
  expect(tools.map((tool) => tool.name)).toContain("app:config:upgrade");
  expect(tools.map((tool) => tool.name)).toContain("db:snapshots");
  expect(tools.map((tool) => tool.name)).toContain("schedule:list");
  expect(tools.map((tool) => tool.name)).toContain("github-actions:plan");
  expect(tools.map((tool) => tool.name)).toContain("app:storage:list");
  // Every tool advertises the per-call appPath selector
  // (about 130 bytes each) and repeats the shared result-envelope shape without its annotations.
  // start and restart results list the services removed from the Landofile (about 220 bytes each),
  // stop --service lists servicesKeptRunning, the default app:check tool returns the same URL
  // check rows start does (about 4.2 KB), each envelope's warnings carry structured issues,
  // the read-only github-actions:list and github-actions:plan tools
  // add about 9.3 KB together, and app:config:get/view share the app:config result union whose
  // set/unset branches carry affectedPaths (about 844 bytes together). meta:recipes:validate's
  // lint union, whose branches show which fields come with which status, and the readiness and
  // valid descriptions add about 1.1 KB; the default meta:templates:validate preview adds about
  // 8.4 KB (its output schema is 7,150 bytes, with the secret and ordinary file entries as a union), while meta:templates:describe measures 9,831
  // bytes and stays explicit-only past the 9,000-byte per-tool pin (measured 115,031 bytes
  // before annotations), and each tool's destructive-hint annotations add about 105 bytes.
  // app:config:lint adds about 4.3 KB: its violations and skipped checks both carry a source location.
  // app:config:upgrade is listing-only over MCP and stays inside the 9 KB per-tool pin.
  // start and restart also return what --dry-run previews (about 3.3 KB each).
  // #2937 tracks the structural fix: stop repeating the shared result envelope in every tool.
  expect(Buffer.byteLength(JSON.stringify({ jsonrpc: "2.0", id: 2, result: catalog }))).toBeLessThan(129_500);
  for (const tool of tools) {
    expect(Buffer.byteLength(JSON.stringify(tool.outputSchema)), tool.name).toBeLessThan(9_000);
  }
  const envelope = Schema.decodeUnknownSync(Schema.JsonObject)(doctor?.structuredContent);
  expect(envelope.ok).toBe(true);
  expect(envelope.result).toBeDefined();
  const error = new LandofileValidationError({
    file: ".lando.yml",
    message: "Invalid input",
    remediation: "Fix input",
    issues: [{ path: ["services", "web"], message: "Unknown service" }],
  });
  const outcomes = [envelope];
  for (const partial of [false, true]) {
    const encoded = await Effect.runPromise(
      buildCommandResultEnvelope({
        command: "meta:doctor",
        resultSchema: Schema.Unknown,
        redactor: createRedactor("secrets"),
        outcome: {
          _tag: "failure",
          error,
          additionalErrors: [],
          ...(partial ? { value: envelope.result } : {}),
        },
        output: { chunks: [{ _tag: "stderr", chunk: "diagnostic tail" }], truncated: true },
      }),
    );
    expect(encoded.error?.issues).toEqual(error.issues);
    expect(encoded.output?.truncated).toBe(true);
    if (partial) expect(encoded.result).toEqual(envelope.result);
    outcomes.push(Schema.decodeUnknownSync(Schema.JsonObject)(encoded));
  }

  const { warnings: _warnings, ...missingWarnings } = envelope;
  for (const [draft, Validator] of schemaDrafts) {
    let validateDoctor: ValidateFunction | undefined;
    for (const { name, outputSchema } of tools) {
      try {
        // Synchronous compilation with a fresh instance has no shared schemas or retrieval.
        const validate = new Validator({ strict: true }).compile(outputSchema);
        if (name === "meta:doctor") validateDoctor = validate;
      } catch (cause) {
        throw new Error(`${draft} could not compile the advertised schema for ${name}`, { cause });
      }
    }
    if (validateDoctor === undefined) throw new TypeError("Missing doctor schema");
    for (const outcome of outcomes) {
      expect(validateDoctor(outcome), `${draft}: ${JSON.stringify(validateDoctor.errors)}`).toBe(true);
    }
    expect(validateDoctor(missingWarnings), draft).toBe(false);
    expect(validateDoctor.errors).toContainEqual(
      expect.objectContaining({ keyword: "required", params: { missingProperty: "warnings" } }),
    );
    expect(validateDoctor({ ...envelope, result: false }), draft).toBe(false);
    expect(validateDoctor.errors).toContainEqual(
      expect.objectContaining({ keyword: "type", instancePath: "/result" }),
    );
  }
}, 30_000);
