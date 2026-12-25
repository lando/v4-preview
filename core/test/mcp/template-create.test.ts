import { afterEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { makeLandoRuntime } from "@lando/core";
import { makeNestedExecute } from "@lando/mcp/execute";
import { resolveCommandCompletion } from "@lando/sdk/command-result";
import { makeMintingCertificateAuthority } from "@lando/sdk/test";
import * as TelemetryLayer from "@lando/telemetry/service";
import { type TelemetryRecord, TelemetrySinks } from "@lando/telemetry/service";
import { Context, Effect, Layer, Predicate, Redacted, Schema } from "effect";
import { templateMcpSpecs } from "../../src/cli/command-specs/templates";
import { CliInvocation, processInvocationContext } from "../../src/runtime/invocation-context";
import { openStdioSession } from "./stdio-session";

const cli = resolve(import.meta.dir, "../../bin/lando.ts");
const roots: string[] = [];
const servers: Array<{ stop(force?: boolean): void }> = [];
afterEach(async () => {
  for (const server of servers.splice(0)) server.stop(true);
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

const git = (cwd: string, env: Record<string, string | undefined>, ...args: string[]): string => {
  const result = Bun.spawnSync(["git", "-c", "core.hooksPath=", ...args], {
    cwd,
    env,
    stdout: "pipe",
    stderr: "pipe",
    timeout: 10_000,
  });
  expect(result.exitCode, result.stderr.toString()).toBe(0);
  return result.stdout.toString().trim();
};

const decodeTools = Schema.decodeUnknownSync(
  Schema.Struct({
    result: Schema.Struct({
      tools: Schema.Array(Schema.Struct({ name: Schema.String, inputSchema: Schema.JsonObject })),
    }),
  }),
);

const decodeResponse = Schema.decodeUnknownSync(
  Schema.Struct({
    result: Schema.Struct({ isError: Schema.Boolean, structuredContent: Schema.JsonObject }),
  }),
);

const decodeError = Schema.decodeUnknownSync(
  Schema.Struct({
    ok: Schema.Literal(false),
    error: Schema.Struct({
      _tag: Schema.String,
      message: Schema.String,
      remediation: Schema.String,
      reason: Schema.optionalKey(Schema.String),
      kind: Schema.optionalKey(Schema.String),
      path: Schema.optionalKey(Schema.String),
      promptName: Schema.optionalKey(Schema.String),
    }),
  }),
);

const decodePlanned = Schema.decodeUnknownSync(
  Schema.Struct({
    ok: Schema.Literal(true),
    result: Schema.Struct({
      status: Schema.Literal("planned"),
      destination: Schema.String,
      files: Schema.Array(Schema.Struct({ path: Schema.String })),
      approval: Schema.Struct({
        requirement: Schema.String,
        planDigest: Schema.optionalKey(Schema.String),
      }),
    }),
  }),
);

const decodeDescribed = Schema.decodeUnknownSync(
  Schema.Struct({
    ok: Schema.Literal(true),
    result: Schema.Struct({
      status: Schema.Literal("described"),
      template: Schema.Struct({ id: Schema.String }),
    }),
  }),
);

const decodeCreated = Schema.decodeUnknownSync(
  Schema.Struct({
    ok: Schema.Literal(true),
    result: Schema.Struct({
      status: Schema.Literal("created"),
      consent: Schema.String,
      destination: Schema.String,
    }),
  }),
);

const call = async (session: ReturnType<typeof openStdioSession>, name: string, args: Schema.JsonObject) => {
  const response = decodeResponse(await session.request("tools/call", { name, arguments: args }));
  return { isError: response.result.isError, envelope: response.result.structuredContent };
};

const onlyError = (envelope: Schema.JsonObject) => decodeError(envelope).error;

const initializeWithElicitation = async (session: ReturnType<typeof openStdioSession>) => {
  const initialized = await session.request("initialize", {
    protocolVersion: "2025-06-18",
    capabilities: { elicitation: {} },
    clientInfo: { name: "mcp-template-create", version: "1" },
  });
  expect(initialized.result).toBeDefined();
  await session.sendRaw(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
};

const structuredPlanned = (envelope: Schema.JsonObject) => decodePlanned(envelope).result;

const fixture = async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "lando-mcp-template-create-")));
  roots.push(root);
  const workdir = join(root, "work");
  const outside = join(root, "outside");
  await mkdir(workdir);
  await mkdir(outside);
  const repo = join(root, "starter-repo");
  await mkdir(join(repo, "files"), { recursive: true });
  await writeFile(
    join(repo, "template.yml"),
    `id: starter
title: Starter
description: MCP template fixture
version: 1.0.0
questions:
  - name: title
    type: text
    message: Page title
`,
  );
  await writeFile(join(repo, "files", "README.md.tmpl"), "# {{ answers.title }}\n");
  const gitEnv = {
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
  git(repo, gitEnv, "init", "-q", "-b", "main", "--template=");
  git(repo, gitEnv, "add", ".");
  git(repo, gitEnv, "commit", "-qm", "Starter");
  const commit = git(repo, gitEnv, "rev-parse", "HEAD");
  const fileLocator = `${Bun.pathToFileURL(repo).href}@${commit}`;
  const env: Record<string, string | undefined> = {
    ...process.env,
    LANDO_USER_DATA_ROOT: join(root, "data"),
    LANDO_USER_CACHE_ROOT: join(root, "cache"),
    LANDO_USER_CONF_ROOT: join(root, "conf"),
    LANDO_SYSTEM_PLUGIN_ROOT: join(root, "system-plugins"),
    LANDO_PROVIDER: "podman",
  };
  const seeded = Bun.spawnSync([process.execPath, cli, "templates:describe", fileLocator, "--format=json"], {
    cwd: root,
    env: { ...env, PATH: process.env.PATH },
    stdout: "pipe",
    stderr: "pipe",
    timeout: 90_000,
  });
  expect(seeded.exitCode, seeded.stderr.toString()).toBe(0);
  // Serve a credential challenge over TLS so the bundled Git client reaches the host-access gate.
  const authority = await Effect.runPromise(
    makeMintingCertificateAuthority().issueCert({
      cn: "127.0.0.1",
      sans: ["127.0.0.1"],
    }),
  );
  const caPath = join(root, "fixture-ca.pem");
  await writeFile(caPath, authority.root.certificate);
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    tls: { cert: authority.certificate, key: Redacted.value(authority.privateKey) },
    fetch: () =>
      new Response("authentication required", {
        status: 401,
        headers: { "www-authenticate": 'Basic realm="fixture"' },
      }),
  });
  servers.push(server);
  return {
    root,
    workdir,
    env: { ...env, LANDO_NETWORK_CA_CERTS: JSON.stringify([caPath]) },
    fileLocator,
    httpsLocator: `https://127.0.0.1:${server.port}/private.git@${commit}`,
    challengeLocator: `https://127.0.0.1:${server.port}/private.git`,
  } as const;
};

const sessionFor = (f: Awaited<ReturnType<typeof fixture>>, flags: readonly string[] = []) =>
  openStdioSession({
    command: [process.execPath, cli, "mcp", ...flags],
    cwd: f.workdir,
    env: { ...f.env, PATH: "/no-such-path" },
  });

const executeBundledTemplateTool = async (
  id: string,
  options: { readonly flags?: Record<string, unknown>; readonly withSession?: true } = {},
) => {
  const spec = templateMcpSpecs.find((candidate) => candidate.id === id);
  if (spec === undefined) throw new TypeError(`Missing tool ${id}`);
  const cwd = await mkdtemp(join(tmpdir(), "lando-mcp-bundled-template-"));
  roots.push(cwd);
  return Effect.runPromise(
    Effect.gen(function* () {
      const context = yield* Layer.build(
        makeLandoRuntime({ bootstrap: "plugins", cwd, plugins: { policy: "bundled-only" } }),
      );
      const execute = makeNestedExecute(
        Context.makeUnsafe<unknown>(context.mapUnsafe),
        {
          sink: { emit: () => Effect.void },
          finish: () => Effect.void,
          ...(options.withSession ? { sessionCwd: cwd } : {}),
        },
        {
          execute: (command) =>
            Effect.exit(Effect.map(command, (value) => resolveCommandCompletion(id, value))),
        },
      );
      return yield* execute(
        { kind: "command", spec },
        {
          appPath: cwd,
          args: { template: "hugo", destination: "site" },
          flags: options.flags ?? {},
          argv: [],
          interaction: "non-interactive",
        },
      );
    }).pipe(Effect.scoped),
  );
};

test.each(["meta:templates:validate", "apps:create"])(
  "%s refuses a relative destination without a session directory",
  async (id) => {
    const outcome = await executeBundledTemplateTool(id);
    expect(outcome).toMatchObject({ _tag: "failure", error: { _tag: "TemplateTargetError" } });
  },
);

test("rejects an own __proto__ answer as an unknown question without mutating the input", async () => {
  const answers: unknown = JSON.parse('{"__proto__": "x"}');
  if (!Predicate.isObject(answers) || !Object.hasOwn(answers, "__proto__"))
    throw new TypeError("Expected an own answer key");
  const prototype: unknown = Object.getPrototypeOf(answers);
  const outcome = await executeBundledTemplateTool("meta:templates:validate", {
    withSession: true,
    flags: { answers },
  });
  expect(outcome).toMatchObject({
    _tag: "failure",
    error: { _tag: "InvalidCliInvocationError", message: expect.stringContaining("__proto__") },
  });
  expect(Object.getPrototypeOf(answers)).toBe(prototype);
});

test("lists default preview tools, omits explicit-only tools, and exposes no yes or trust inputs", async () => {
  // Given a default MCP session over a closed Git template
  const f = await fixture();
  const session = sessionFor(f);
  try {
    await session.initialize();

    // When listing tools without allowances
    const listed = decodeTools(await session.request("tools/list"));
    const names = listed.result.tools.map(({ name }) => name);

    // Then validate is default, describe and apply stay explicit-only
    expect(names).toContain("meta:templates:list");
    expect(names).toContain("meta:templates:validate");
    expect(names).not.toContain("meta:templates:describe");
    expect(names).not.toContain("apps:create");
    expect(names).not.toContain("meta:templates:trust");
    const validate = listed.result.tools.find(({ name }) => name === "meta:templates:validate");
    if (validate === undefined) throw new TypeError("Missing validate tool");
    expect(validate.inputSchema).toMatchObject({
      required: ["args"],
      properties: {
        flags: {
          properties: {
            answers: { type: "object" },
            name: { type: "string" },
          },
        },
        args: {
          required: ["template", "destination"],
          properties: {
            template: { type: "string" },
            destination: { type: "string" },
          },
        },
      },
    });
    expect(validate.inputSchema).not.toHaveProperty("properties.flags.properties.yes");
    expect(validate.inputSchema).not.toHaveProperty("properties.flags.properties.trust");
    expect(validate.inputSchema).not.toHaveProperty("properties.flags.properties.approve");
    expect(validate.inputSchema).not.toHaveProperty("properties.flags.properties.index-url");

    // And an unallowed apply call does not reach the command
    const denied = await session.request("tools/call", {
      name: "apps:create",
      arguments: { args: { template: f.httpsLocator, destination: "denied" } },
    });
    expect(denied.result ?? denied.error).toBeDefined();
    await expect(readFile(join(f.workdir, "denied", "README.md"), "utf8")).rejects.toMatchObject({
      code: "ENOENT",
    });
  } finally {
    await session.finish();
  }
}, 120_000);

test("previews a remote plan with an unmasked plan digest and rejects invalid inputs", async () => {
  // Given a session over a closed Git template
  const f = await fixture();
  const session = sessionFor(f);
  try {
    await initializeWithElicitation(session);

    // When previewing with typed answers
    const previewed = await call(session, "meta:templates:validate", {
      args: { template: f.httpsLocator, destination: "site" },
      flags: { answers: { title: "Welcome" } },
    });
    const planned = structuredPlanned(previewed.envelope);
    const digest = planned.approval.planDigest;

    // Then the exact digest is in structuredContent, not redacted
    expect(planned.approval.requirement).toBe("consent");
    expect(digest).toMatch(/^v1:[a-f0-9]{64}$/u);
    if (digest === undefined) throw new TypeError("Expected a plan digest");
    expect(JSON.stringify(previewed.envelope)).toContain(digest);

    // A typed answer with the wrong type is rejected by prompt validation
    const invalidAnswer = await call(session, "meta:templates:validate", {
      args: { template: f.httpsLocator, destination: "typed-site" },
      flags: { answers: { title: 7 } },
    });
    expect(onlyError(invalidAnswer.envelope)).toMatchObject({
      _tag: "PromptValidationError",
      promptName: "title",
    });

    // An unanswered required question fails without prompting
    const unanswered = await call(session, "meta:templates:validate", {
      args: { template: f.httpsLocator, destination: "unanswered-site" },
    });
    expect(onlyError(unanswered.envelope)).toMatchObject({
      _tag: "InteractionRequiredError",
      promptName: "title",
    });

    // Schema rejects CLI-only or unknown inputs before execution
    for (const [flags, path] of [
      [{ yes: true }, "flags.yes"],
      [{ trust: true }, "flags.trust"],
      [{ approve: digest }, "flags.approve"],
      [{ "dry-run": true }, "flags.dry-run"],
      [{ describe: true }, "flags.describe"],
      [{ answer: ["title=Welcome"] }, "flags.answer"],
      [{ "index-url": "https://example.test/index.json" }, "flags.index-url"],
      [{ nope: true }, "flags.nope"],
    ] as const) {
      const refused = await call(session, "meta:templates:validate", {
        args: { template: f.httpsLocator, destination: "schema-site" },
        flags,
      });
      expect(onlyError(refused.envelope)).toMatchObject({ _tag: "McpToolInputError", path });
      expect(refused.isError).toBe(true);
    }

    // Local paths and file:// locators are refused over MCP
    const local = await call(session, "meta:templates:validate", {
      args: { template: f.root, destination: "local-site" },
    });
    expect(onlyError(local.envelope)).toMatchObject({
      _tag: "TemplateSourceError",
      kind: "invalid-locator",
    });
    const file = await call(session, "meta:templates:validate", {
      args: { template: f.fileLocator, destination: "file-site" },
    });
    expect(onlyError(file.envelope)).toMatchObject({
      _tag: "TemplateSourceError",
      kind: "invalid-locator",
    });

    // A destination outside the session, and an appPath outside the session, are refused
    for (const input of [
      { args: { template: f.httpsLocator, destination: "../escape" } },
      { args: { template: f.httpsLocator, destination: "site" }, appPath: "../outside" },
    ]) {
      const escaped = await call(session, "meta:templates:validate", input);
      expect(onlyError(escaped.envelope)).toMatchObject({ _tag: "TemplateTargetError" });
    }

    // SSH and credential-challenged HTTPS sources refuse host access
    for (const template of ["git@example.test:repo.git", f.challengeLocator]) {
      const refused = await call(session, "meta:templates:validate", {
        args: { template, destination: "auth-site" },
      });
      expect(onlyError(refused.envelope)).toMatchObject({ _tag: "TemplateSourceError", kind: "auth" });
    }
    await expect(readFile(join(f.workdir, "auth-site", "README.md"), "utf8")).rejects.toMatchObject({
      code: "ENOENT",
    });
    const finished = await session.finish();
    expect(finished.messages.some((message) => message.method === "elicitation/create")).toBe(false);
  } finally {
    await session.finish().catch(() => undefined);
  }
}, 180_000);

test("reviewed index trust failures do not disclose the CA file in MCP", async () => {
  const f = await fixture();
  const conf = join(f.root, "conf");
  await mkdir(conf, { recursive: true });
  const origin = new URL(f.challengeLocator).origin;
  await writeFile(join(conf, "config.yml"), `sources:\n  indexUrl: ${origin}/index.json\n`);
  const session = sessionFor(
    {
      ...f,
      env: { ...f.env, LANDO_NETWORK_CA_CERTS: JSON.stringify([join(f.root, "synthetic-mcp-ca.pem")]) },
    },
    ["--allow", "meta:templates:describe"],
  );
  try {
    await session.initialize();
    const reply = await session.request("tools/call", {
      name: "meta:templates:describe",
      arguments: { args: { template: "index:static-site" } },
    });
    expect(JSON.stringify(reply)).not.toContain("synthetic-mcp-ca.pem");
    const { isError, structuredContent } = decodeResponse(reply).result;
    expect(isError).toBe(true);
    expect(onlyError(structuredContent)).toMatchObject({
      _tag: "TemplateSourceError",
      kind: "index-unavailable",
      reason: "trust",
      message: expect.stringContaining("configured CA certificate could not be loaded"),
    });
  } finally {
    await session.finish().catch(() => undefined);
  }
}, 180_000);

test("applies only the exact plan digest, with explicit allow, and refuses non-files templates", async () => {
  // Given a session that explicitly allows apply and describe
  const f = await fixture();
  const session = sessionFor(f, ["--allow", "apps:create", "--allow", "meta:templates:describe"]);
  try {
    await session.initialize();
    const listed = decodeTools(await session.request("tools/list"));
    const names = listed.result.tools.map(({ name }) => name);
    expect(names).toContain("apps:create");
    expect(names).toContain("meta:templates:describe");
    expect(names).toContain("meta:templates:validate");

    // A described tool still works with explicit allowance
    const described = decodeDescribed(
      (await call(session, "meta:templates:describe", { args: { template: "hugo" } })).envelope,
    );
    expect(described.result.template.id).toBe("hugo");

    // Preview the remote plan and keep its exact digest
    const metadata = await call(session, "meta:templates:validate", {
      args: { template: f.httpsLocator, destination: "site" },
      flags: { answers: { title: "Welcome" } },
    });
    const plan = structuredPlanned(metadata.envelope);
    const digest = plan.approval.planDigest;
    if (digest === undefined) throw new TypeError("Expected a plan digest");

    // A stale digest fails plan-changed without writing anything or echoing either digest
    const stale = `v1:${"0".repeat(64)}`;
    const refused = await call(session, "apps:create", {
      args: { template: f.httpsLocator, destination: "site" },
      flags: { answers: { title: "Welcome" }, approve: stale },
    });
    const staleError = onlyError(refused.envelope);
    expect(staleError).toMatchObject({ _tag: "TemplateConsentRequiredError", reason: "plan-changed" });
    expect(JSON.stringify(refused.envelope)).not.toContain(stale);
    expect(JSON.stringify(refused.envelope)).not.toContain(digest);
    await expect(readFile(join(f.workdir, "site", "README.md"), "utf8")).rejects.toMatchObject({
      code: "ENOENT",
    });

    // No digest on a consent plan fails with the MCP remediation
    const missing = await call(session, "apps:create", {
      args: { template: f.httpsLocator, destination: "site" },
      flags: { answers: { title: "Welcome" } },
    });
    const missingError = onlyError(missing.envelope);
    expect(missingError).toMatchObject({
      _tag: "TemplateConsentRequiredError",
      reason: "consent-required",
    });
    expect(missingError.remediation).toContain("meta:templates:validate");
    expect(missingError.remediation).toContain("flags.approve");

    // The exact digest applies the plan and writes its files
    const applied = decodeCreated(
      (
        await call(session, "apps:create", {
          args: { template: f.httpsLocator, destination: "site" },
          flags: { answers: { title: "Welcome" }, approve: digest },
        })
      ).envelope,
    );
    expect(applied.result).toMatchObject({ status: "created", consent: "approved" });
    expect(await readFile(join(f.workdir, "site", "README.md"), "utf8")).toBe("# Welcome\n");

    // Apply accepts no CLI-only inputs
    for (const [flags, path] of [
      [{ yes: true }, "flags.yes"],
      [{ trust: true }, "flags.trust"],
      [{ "dry-run": true }, "flags.dry-run"],
      [{ describe: true }, "flags.describe"],
      [{ answers: "answers.json" }, "flags.answers"],
      [{ answer: ["title=Welcome"] }, "flags.answer"],
      [{ nope: true }, "flags.nope"],
    ] as const) {
      const refusedInput = await call(session, "apps:create", {
        args: { template: f.httpsLocator, destination: "second-site" },
        flags,
      });
      expect(onlyError(refusedInput.envelope)).toMatchObject({
        _tag: "McpToolInputError",
        path,
      });
    }

    // Bundled plans have no digest and are preview-only over MCP
    const bundled = await call(session, "meta:templates:validate", {
      args: { template: "hugo", destination: "hugo-site" },
    });
    const bundledPlan = structuredPlanned(bundled.envelope);
    expect(bundledPlan.approval).toMatchObject({ requirement: "exempt" });
    expect(bundledPlan.approval.planDigest).toBeUndefined();
    const bundledApply = await call(session, "apps:create", {
      args: { template: "hugo", destination: "hugo-site" },
    });
    expect(onlyError(bundledApply.envelope)).toMatchObject({
      _tag: "TemplateConsentRequiredError",
      reason: "caller-not-authorized",
    });

    // A template with a Lando part previews but cannot be applied over MCP
    const landoPreview = await call(session, "meta:templates:validate", {
      args: { template: "mean", destination: "mean-site" },
    });
    expect(structuredPlanned(landoPreview.envelope).status).toBe("planned");
    const landoApply = await call(session, "apps:create", {
      args: { template: "mean", destination: "mean-site" },
    });
    expect(onlyError(landoApply.envelope)).toMatchObject({ _tag: "TemplatePolicyError" });
  } finally {
    await session.finish();
  }
}, 180_000);

test("MCP template apply records coarse completion telemetry only after approved publication", async () => {
  const f = await fixture();
  const records: TelemetryRecord[] = [];
  const sinks = Layer.succeed(TelemetrySinks, [
    {
      id: "capture",
      record: (event, data) =>
        Effect.sync(() => {
          records.push({ event, data });
        }),
    },
  ]);
  const telemetry = TelemetryLayer.layer(true).pipe(Layer.provide(sinks));
  const specById = (id: string) => {
    const spec = templateMcpSpecs.find((candidate) => candidate.id === id);
    if (spec === undefined) throw new TypeError(`Missing tool ${id}`);
    return spec;
  };
  await Effect.runPromise(
    Effect.gen(function* () {
      const runtime = Layer.merge(
        makeLandoRuntime({
          bootstrap: "plugins",
          cwd: f.workdir,
          plugins: { policy: "bundled-only" },
          telemetry: true,
        }),
        telemetry,
      );
      const context = yield* Layer.build(runtime).pipe(
        Effect.provideService(CliInvocation, {
          ...processInvocationContext(),
          cwd: f.workdir,
          env: { ...f.env, PATH: "/no-such-path" },
        }),
      );
      const runTool = (id: string, args: Record<string, unknown>, flags: Record<string, unknown> = {}) => {
        const spec = specById(id);
        const execute = makeNestedExecute(
          Context.makeUnsafe<unknown>(context.mapUnsafe),
          { sink: { emit: () => Effect.void }, finish: () => Effect.void, sessionCwd: f.workdir },
          {
            execute: (command) =>
              Effect.exit(Effect.map(command, (value) => resolveCommandCompletion(id, value))),
          },
        );
        return execute(
          { kind: "command", spec },
          { appPath: f.workdir, args, flags, argv: [], interaction: "non-interactive" },
        );
      };

      const described = yield* runTool("meta:templates:describe", { template: "hugo" });
      expect(described._tag).toBe("success");
      const validated = yield* runTool(
        "meta:templates:validate",
        { template: f.httpsLocator, destination: "mcp-telemetry-site" },
        { answers: { title: "Welcome" } },
      );
      expect(validated._tag, JSON.stringify(validated)).toBe("success");
      if (validated._tag !== "success") throw new Error("Expected a validated MCP template plan");
      const digest = Schema.decodeUnknownSync(
        Schema.Struct({
          approval: Schema.Struct({ planDigest: Schema.String }),
        }),
      )(validated.value).approval.planDigest;

      const consentRefused = yield* runTool(
        "apps:create",
        { template: f.httpsLocator, destination: "mcp-telemetry-site" },
        { answers: { title: "Welcome" } },
      );
      expect(consentRefused).toMatchObject({
        _tag: "failure",
        error: { _tag: "TemplateConsentRequiredError", reason: "consent-required" },
      });
      const policyRefused = yield* runTool("apps:create", { template: "mean", destination: "mean-site" });
      expect(policyRefused).toMatchObject({ _tag: "failure", error: { _tag: "TemplatePolicyError" } });
      expect(records).toEqual([]);

      const created = yield* runTool(
        "apps:create",
        { template: f.httpsLocator, destination: "mcp-telemetry-site" },
        { answers: { title: "Welcome" }, approve: digest },
      );
      expect(created).toMatchObject({
        _tag: "success",
        value: { status: "created", consent: "approved" },
      });
    }).pipe(Effect.scoped),
  );
  expect(await readFile(join(f.workdir, "mcp-telemetry-site", "README.md"), "utf8")).toBe("# Welcome\n");
  expect(records).toEqual([
    { event: "template-completion", data: { sourceKind: "git", stepKinds: ["files"], outcome: "success" } },
  ]);
}, 120_000);
