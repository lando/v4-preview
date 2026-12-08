import { expect, test } from "bun:test";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { Effect } from "effect";
import { fixtureRoot } from "./app-fixture";
import { openStdioSession } from "./stdio-session";

test("clean MCP EOF exits promptly even with a stalled app-plan cache write", async () => {
  const root = await fixtureRoot("mcp-cache-eof");
  const session = openStdioSession({
    command: [process.execPath, join(import.meta.dirname, "slow-cache-stdio-cli.ts")],
    cwd: root,
    env: { ...process.env },
  });
  try {
    expect(await session.initialize()).toHaveProperty("result");
    const closed = await Effect.runPromise(
      Effect.tryPromise(() => session.finish()).pipe(Effect.timeout("7 seconds")),
    );
    expect(closed).toMatchObject({ exit: 0, stderr: "" });
  } finally {
    if (session.child.exitCode === null) session.child.kill();
    await session.child.exited;
    await rm(root, { recursive: true, force: true });
  }
}, 30_000);
