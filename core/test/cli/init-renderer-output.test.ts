import { describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import * as LandoEventService from "@lando/engine/services/event-service";
import { RedactionService } from "@lando/redaction/service";
import { createBufferedRendererIO } from "@lando/renderer/io";
import { EventService } from "@lando/sdk/services";
import { Effect, Layer } from "effect";

import { makeInitWarning, renderInitCompletion } from "../../src/cli/commands/init-output.ts";
import { runWithRendererHandling } from "../../src/cli/renderer-boundary.ts";
import { initAppWithOwnerOnlyFileAccess as initApp } from "../_support/private-file-access.ts";

const redaction = Layer.effect(
  RedactionService,
  Effect.gen(function* () {
    const service = yield* RedactionService;
    yield* service.registerValues(["private-token"]);
    return service;
  }),
).pipe(Layer.provide(RedactionService.layer));

const withTemp = async (run: (root: string) => Promise<void>) => {
  const root = await mkdtemp(join(tmpdir(), "lando-init-output-"));
  try {
    await run(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
};

// Interpret cursor movement instead of stripping ANSI: a missed rewind leaves old headers visible.
const screenText = (chunks: readonly string[], columns: number): string => {
  const lines: string[][] = [[]];
  let row = 0;
  let column = 0;
  const escapes = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*[A-Za-z]|[\\s\\S]`, "gu");
  for (const token of chunks.join("").match(escapes) ?? []) {
    if (token.startsWith("\u001b[")) {
      if (token.endsWith("A")) row = Math.max(0, row - Number(token.slice(2, -1) || "1"));
      if (token.endsWith("J")) {
        lines[row] = (lines[row] ?? []).slice(0, column);
        lines.length = row + 1;
      }
    } else if (token === "\r") column = 0;
    else if (token === "\n") {
      row += 1;
      lines[row] ??= [];
    } else {
      if (column === columns) {
        row += 1;
        column = 0;
      }
      lines[row] ??= [];
      const line = lines[row];
      if (line !== undefined) line[column++] = token;
    }
  }
  return lines.map((line) => line.join("")).join("\n");
};

describe("init recipe output through the command renderer", () => {
  test("prints a Drupal CMS next step once with one completed TTY tree", async () => {
    await withTemp(async (root) => {
      const chunks: string[] = [];
      const resize = new EventEmitter();
      const terminal = new Proxy(process.stderr, {
        get: (target, key) => {
          if (key === "write")
            return (chunk: string) => {
              chunks.push(chunk);
              return true;
            };
          if (key === "on") return resize.on.bind(resize);
          if (key === "off") return resize.off.bind(resize);
          if (key === "columns") return 120;
          if (key === "rows") return 30;
          return Reflect.get(target, key);
        },
      });
      const base = createBufferedRendererIO({
        isTTY: true,
        stdoutIsTTY: true,
        stdoutColumns: 120,
        terminalColumns: 120,
        terminalRows: 30,
      });
      const io = {
        ...base,
        externalOutputStream: terminal,
        writeStdout: (chunk: string | Uint8Array) => {
          base.writeStdout(chunk);
          chunks.push(typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk));
        },
        writeStderr: (chunk: string | Uint8Array) => {
          base.writeStderr(chunk);
          chunks.push(typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk));
        },
      };
      await runWithRendererHandling(
        Effect.gen(function* () {
          const events = yield* EventService;
          return yield* Effect.tryPromise(() =>
            initApp({
              cwd: root,
              userDataRoot: join(root, "data"),
              recipe: "drupal-cms",
              name: "cms-output",
              yes: true,
              nonInteractive: true,
              events,
            }),
          );
        }),
        {
          runtime: Layer.merge(LandoEventService.layer, redaction),
          rendererMode: "lando",
          io,
          command: "apps:init",
          invocation: {
            commandId: "apps:init",
            argv: [],
            args: {},
            flags: {},
            cwd: root,
            invocationId: "init-output",
          },
          formatError: ({ error }) => String(error),
          setExitCode: () => undefined,
          render: (result) => renderInitCompletion(result, false),
        },
      );
      const screen = screenText(chunks, 120);
      expect(screen).toContain("Run 'lando start'");
      expect(screen.match(/\u256D\u2500 apps:init/g)).toHaveLength(1);
      expect(screen.match(/Run 'lando start'/g)).toHaveLength(1);
      expect(screen).toMatch(/Rendered 1 file\b/);
      expect(base.stdout()).toContain("Run 'lando start'");
      expect(base.stdout()).not.toContain("apps:init");
    });
  });

  const secretWarning = {
    code: "LANDO_RECIPE_CHECKSUM_UNVERIFIED",
    message: "No --checksum supplied for tarball recipe https://example.test/private-token.tgz.",
    remediation: "Pass --checksum to verify the archive on future runs.",
    context: { source: "https://example.test/private-token.tgz", sha256: "a".repeat(64) },
  } as const;

  test.each(["json", "yaml", "ndjson"] as const)(
    "reports recipe warnings as redacted coded warnings in the %s document",
    async (format) => {
      const io = createBufferedRendererIO();
      await runWithRendererHandling(
        Effect.gen(function* () {
          const warn = yield* makeInitWarning();
          yield* Effect.promise(() => warn(secretWarning));
          return {};
        }),
        {
          runtime: Layer.merge(LandoEventService.layer, redaction),
          rendererMode: "lando",
          resultFormat: format,
          io,
          formatError: ({ error }) => String(error),
          setExitCode: () => undefined,
          render: () => undefined,
        },
      );
      expect(io.stdout()).toContain("LANDO_RECIPE_CHECKSUM_UNVERIFIED");
      expect(io.stdout()).toContain("https://example.test/[redacted].tgz");
      expect(io.stdout() + io.stderr()).not.toContain("private-token");
      if (format === "json")
        expect(JSON.parse(io.stdout()).warnings).toEqual([
          expect.objectContaining({
            code: "LANDO_RECIPE_CHECKSUM_UNVERIFIED",
            context: { source: "https://example.test/[redacted].tgz", sha256: "a".repeat(64) },
          }),
        ]);
    },
  );

  test("text renderer prints redacted recipe warnings with their remediation on stderr", async () => {
    const io = createBufferedRendererIO();
    await runWithRendererHandling(
      Effect.gen(function* () {
        const warn = yield* makeInitWarning();
        yield* Effect.promise(() => warn(secretWarning));
      }),
      {
        runtime: Layer.merge(LandoEventService.layer, redaction),
        rendererMode: "plain",
        io,
        formatError: ({ error }) => String(error),
        setExitCode: () => undefined,
        render: () => undefined,
      },
    );
    expect(io.stdout()).toBe("");
    expect(io.stderr()).toContain(
      "No --checksum supplied for tarball recipe https://example.test/[redacted].tgz.",
    );
    expect(io.stderr()).toContain("Pass --checksum to verify the archive on future runs.");
    expect(io.stderr()).not.toContain("private-token");
  });

  test("JSON renderer streams recipe warnings as coded stderr events", async () => {
    const io = createBufferedRendererIO();
    await runWithRendererHandling(
      Effect.gen(function* () {
        const warn = yield* makeInitWarning();
        yield* Effect.promise(() => warn(secretWarning));
      }),
      {
        runtime: Layer.merge(LandoEventService.layer, redaction),
        rendererMode: "json",
        io,
        formatError: ({ error }) => String(error),
        setExitCode: () => undefined,
        render: () => undefined,
      },
    );
    expect(io.stdout()).toBe("");
    const events = io.stderrLines().map((line) => JSON.parse(line).payload);
    expect(events).toContainEqual(
      expect.objectContaining({
        _tag: "message.warn",
        code: "LANDO_RECIPE_CHECKSUM_UNVERIFIED",
        body: "No --checksum supplied for tarball recipe https://example.test/[redacted].tgz.",
      }),
    );
  });

  test("quotes controls in human recipe messages but preserves line breaks", async () => {
    await withTemp(async (root) => {
      const result = await initApp({
        cwd: root,
        userDataRoot: join(root, "data"),
        recipe: "drupal-cms",
        name: "cms-messages",
        yes: true,
        nonInteractive: true,
      });
      const messages = ["First\rline\nSecond"];
      expect(renderInitCompletion({ ...result, messages }, false)).toContain("First\\u000dline\nSecond");
      expect(messages).toEqual(["First\rline\nSecond"]);

      const withSkills = {
        ...result,
        agentSkills: {
          verb: "install" as const,
          appRoot: result.directory,
          entries: [{ id: "lando", path: ".agents/skills/lando/SKILL.md", action: "create" as const }],
        },
      };
      const decorated = renderInitCompletion(withSkills, false, {
        mode: "lando",
        format: "text",
        columns: 80,
        isTTY: true,
        colorMode: "never",
      });
      expect(decorated).toContain("Agent skills");
      expect(decorated).toContain("+ .agents/skills/lando/SKILL.md");
      expect(decorated).not.toContain("Installed agent skills in ");

      const plain = renderInitCompletion(withSkills, false);
      expect(plain).toContain("Installed agent skills in ");
      expect(plain).toContain("+ .agents/skills/lando/SKILL.md (create)");
    });
  });

  test("native dispatcher emits a parseable JSON envelope for real Drupal CMS init", async () => {
    await withTemp(async (root) => {
      const child = Bun.spawn({
        cmd: [
          process.execPath,
          resolve(import.meta.dirname, "../../bin/lando.ts"),
          "init",
          "cms-json",
          "--recipe=drupal-cms",
          "--yes",
          "--format=json",
        ],
        cwd: root,
        env: {
          ...process.env,
          LANDO_USER_DATA_ROOT: join(root, "data"),
          LANDO_USER_CACHE_ROOT: join(root, "cache"),
        },
        stdout: "pipe",
        stderr: "pipe",
      });
      const [code, stdout, stderr] = await Promise.all([
        child.exited,
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
      ]);
      expect(code).toBe(0);
      const output = JSON.parse(stdout);
      expect(output.ok).toBe(true);
      expect(output.result.messages.join("\n")).toContain("Run 'lando start'");
      expect(stderr).not.toContain("Run 'lando start'");
    });
  });
});
