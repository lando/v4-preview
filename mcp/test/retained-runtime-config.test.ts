import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as ConfigLayer from "@lando/engine/services/config";
import { makeNestedExecute } from "@lando/mcp/execute";
import { resolveCommandCompletion } from "@lando/sdk/command-result";
import { ConfigService } from "@lando/sdk/services";
import { Context, Effect, Layer, Schema } from "effect";

/**
 * Pins the documented contract: a long-lived retained runtime keeps the
 * global config snapshot it started with. Editing `config.yml` between two
 * tool calls does not change what the session sees; rebuilding the runtime
 * (restarting the MCP server) picks the new value up.
 */
test("retained MCP runtime keeps its startup global config until restart", async () => {
  const root = await mkdtemp(join(tmpdir(), "lando-mcp-config-"));
  const configFile = join(root, "config.yml");
  const writeConfig = (domain: string) => writeFile(configFile, `proxy:\n  defaultDomain: ${domain}\n`);
  // One runtime build reads config.yml once, like `lando mcp serve` startup.
  const buildRuntime = () =>
    Effect.runPromise(
      Effect.scoped(
        Layer.build(
          ConfigLayer.layerWith({
            env: {},
            sources: { user: true, env: false },
            rootOverrides: {
              userConfRoot: root,
              userDataRoot: join(root, "data"),
              userCacheRoot: join(root, "cache"),
            },
          }),
        ),
      ),
    );
  const entry = {
    kind: "command" as const,
    spec: {
      id: "config:default-domain",
      summary: "Read the global default domain",
      resultSchema: Schema.Unknown,
      run: () =>
        Effect.flatMap(ConfigService, (config) =>
          Effect.map(config.get("proxy"), (proxy) => proxy?.defaultDomain),
        ),
    },
  };
  const input = { argv: [], args: {}, flags: {}, interaction: "non-interactive" as const };
  const callTool = (context: Context.Context<unknown>) =>
    Effect.runPromise(
      makeNestedExecute(
        context,
        { sink: { emit: () => Effect.void }, finish: () => Effect.void },
        {
          execute: (command) =>
            Effect.exit(Effect.map(command, (value) => resolveCommandCompletion(entry.spec.id, value))),
        },
      )(entry, { ...input, appPath: root }),
    );
  try {
    await writeConfig("first.example.test");
    const retained = Context.makeUnsafe<unknown>((await buildRuntime()).mapUnsafe);

    // First tool call sees the startup value.
    expect<unknown>(await callTool(retained)).toEqual({
      _tag: "success",
      value: "first.example.test",
      exitCode: 0,
    });

    // Editing config.yml mid-session does not leak into the retained runtime.
    await writeConfig("second.example.test");
    expect<unknown>(await callTool(retained)).toEqual({
      _tag: "success",
      value: "first.example.test",
      exitCode: 0,
    });

    // A rebuilt runtime (server restart) reads the new value.
    const restarted = Context.makeUnsafe<unknown>((await buildRuntime()).mapUnsafe);
    expect<unknown>(await callTool(restarted)).toEqual({
      _tag: "success",
      value: "second.example.test",
      exitCode: 0,
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
