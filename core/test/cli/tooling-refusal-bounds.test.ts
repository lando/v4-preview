import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { compileToolingCommands } from "@lando/engine/cache/command-compiler";
import { createBufferedRendererIO } from "@lando/renderer/io";
import { ToolingCompileError } from "@lando/sdk/errors";
import { LandofileShape } from "@lando/sdk/schema";
import { createRedactor, isRedactionTokenBoundaryUnit } from "@lando/sdk/secrets";
import { Effect, Schema } from "effect";
import { resolveInvocationHead } from "../../src/cli/invocation-parse";
import { refuseToolingInvocation } from "../../src/cli/tooling-refusal";
import { normalizedToolingRoute } from "../../src/cli/tooling-route";
import { unavailableToolingError } from "../../src/cli/tooling-unavailable";

const bytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).byteLength;

test("cached refusal stays within disclosure bounds after whole-token redaction", async () => {
  const root = await mkdtemp(join(tmpdir(), "lando-refusal-bounds-"));
  try {
    const depth = 6;
    const tokensPerDirectory = 32;
    const app = join(root, ...Array<string>(depth).fill(`dir${" wxyz".repeat(tokensPerDirectory)} end`));
    await mkdir(app, { recursive: true });
    const sourcePath = join(app, ".lando.yml");
    const redactedSourcePath = join(
      root,
      ...Array<string>(depth).fill(`dir${" [redacted]".repeat(tokensPerDirectory)} end`),
      ".lando.yml",
    );
    const flagPrefix = "wxyz-".repeat(160);
    const names = Array.from({ length: 10 }, (_, index) => `${flagPrefix}${index}`);
    const authored = {
      name: "refusal-bounds",
      tooling: {
        bad: {
          cmd: "echo must-not-run",
          flags: Object.fromEntries(names.map((name) => [name, { alias: "q" }])),
        },
      },
    };
    await writeFile(sourcePath, Bun.YAML.stringify(authored));
    const landofile = Schema.decodeUnknownSync(LandofileShape)(authored, { onExcessProperty: "error" });
    const [entry] = compileToolingCommands(landofile, createRedactor("secrets").redactString, {
      sourcePath,
      toolingSource: () => ({
        path: sourcePath,
        locate: (path) => ({ layer: "canonical", file: sourcePath, path }),
      }),
    });
    if (entry === undefined) throw new Error("Missing compiled task");
    const route = normalizedToolingRoute(entry, {
      names: { primary: entry.id, extras: [] },
      resolution: { typed: entry.id, kind: "canonical", fixed: false },
    });
    const refusal = await Effect.runPromise(unavailableToolingError(route));
    if (!(refusal instanceof ToolingCompileError)) throw new Error("Missing cached compile diagnostic");
    expect(bytes(refusal)).toBeLessThanOrEqual(16 * 1024);
    expect(bytes(refusal.message)).toBeLessThanOrEqual(1024);
    const argv = ["bad", "--renderer=wxyz", "--json"];
    const head = resolveInvocationHead(argv);
    const io = createBufferedRendererIO();
    const statuses: number[] = [];

    await refuseToolingInvocation({
      route,
      refusal,
      head,
      rawArgv: argv,
      configGlobals: {},
      context: {
        cwd: app,
        env: {},
        io,
        setExitCode: (code) => {
          statuses.push(code);
        },
      },
    });

    const envelope = Schema.decodeUnknownSync(
      Schema.Struct({ ok: Schema.Literal(false), error: Schema.Unknown }),
    )(JSON.parse(io.stdout()));
    expect(bytes(envelope.error)).toBeLessThanOrEqual(16 * 1024);
    const emitted = Schema.decodeUnknownSync(ToolingCompileError)(envelope.error);
    expect(statuses).toEqual([1]);
    expect(bytes(emitted.message)).toBeLessThanOrEqual(1024);
    expect(bytes(emitted.remediation)).toBeLessThanOrEqual(1024);
    expect(emitted.issues.length).toBeLessThanOrEqual(8);
    expect(emitted.issues.length).toBeLessThan(refusal.issues.length);
    expect(emitted.issues.length + emitted.omittedIssueCount).toBe(9);
    expect(emitted.source).toEqual({ path: redactedSourcePath, task: "bad" });
    expect(emitted.source?.path.match(/\[redacted\]/gu)).toHaveLength(depth * tokensPerDirectory);
    const output = io.stdout() + io.stderr();
    const wholeCanary = [...output.matchAll(/wxyz/gu)].some(
      ({ index, 0: token }) =>
        isRedactionTokenBoundaryUnit(index === 0 ? undefined : output.charCodeAt(index - 1)) &&
        isRedactionTokenBoundaryUnit(
          index + token.length === output.length ? undefined : output.charCodeAt(index + token.length),
        ),
    );
    expect(wholeCanary).toBe(false);
    const firstName = `${flagPrefix}0`;
    expect(emitted.issues.length).toBeGreaterThan(0);
    for (const issue of emitted.issues) {
      expect(issue.reason).toBe("alias-collision");
      expect(names).toContain(String(issue.path[3]));
      expect(issue.source).toEqual({ layer: "canonical", file: redactedSourcePath, path: issue.path });
      expect(issue.related).toEqual([
        {
          path: ["tooling", "bad", "flags", firstName, "alias"],
          source: {
            layer: "canonical",
            file: redactedSourcePath,
            path: ["tooling", "bad", "flags", firstName, "alias"],
          },
        },
      ]);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
