import { expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { WorkspaceReceipt } from "@lando/sdk/schema";
import { Effect, Schema } from "effect";
import { git } from "./target-crash-child.ts";
import { fixture } from "./target-fixture.ts";

const interruptedCreate = Effect.gen(function* () {
  const h = yield* fixture({ missing: true });
  const repo = h.repository.root;
  git(h.root, "init", "-q", "--template=", repo);
  git(repo, "-c", "user.name=A", "-c", "user.email=a@b", "commit", "-q", "--allow-empty", "-m", "base");
  const intent = {
    ...h.create("crash"),
    workspaceId: "ws_01JD8Z4K6M",
    commit: git(repo, "rev-parse", "HEAD"),
    cpus: 1,
  };
  const { scope, workspaceId, requestId } = intent;
  const selection = { scope, workspaceId, requestId, origin: h.origin };
  const cmd = [
    process.execPath,
    join(import.meta.dir, "target-crash-child.ts"),
    h.root,
    JSON.stringify(intent),
  ];
  const retry = () => {
    const child = Bun.spawnSync(cmd, { timeout: 15_000 });
    expect(child.exitCode, child.stderr.toString()).toBe(0);
    return Schema.decodeUnknownSync(Schema.fromJsonString(WorkspaceReceipt))(child.stdout.toString());
  };

  yield* Effect.promise(async () => {
    const child = Bun.spawn(cmd, {
      stdin: "pipe",
      stdout: "pipe",
      stderr: "inherit",
      timeout: 15_000,
    });
    try {
      const signal = await child.stdout.getReader().read();
      expect(new TextDecoder().decode(signal.value)).toBe("1");
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      await child.exited;
    }
    expect(child.signalCode).toBe("SIGKILL");
  });
  expect(yield* h.target.status(selection)).toMatchObject({
    workspace: { state: "creating", generation: 1 },
    pending: { requestId, delivery: "unfinished", completed: ["checkout"] },
  });

  // The app is running, but another operation's readiness cannot confirm this one.
  const ready = join(h.root, "ready");
  const token = readFileSync(ready, "utf8");
  writeFileSync(ready, "another-operation");
  expect(retry()).toMatchObject({ delivery: "unfinished", completed: ["checkout"] });
  expect((yield* h.target.status(selection)).workspace).toMatchObject({
    state: "partial",
    generation: 1,
    claim: { cpus: intent.cpus },
  });
  writeFileSync(ready, token);
  const settled = retry();
  expect(settled).toMatchObject({
    requestId,
    workspaceId,
    delivery: "settled",
    completed: ["checkout", "activate"],
    workspace: {
      state: "running",
      generation: 1,
      services: ["worker"],
      claim: { cpus: intent.cpus, enforcement: "per-container" },
    },
  });
  // This target has no owners installed: replay can only return the durable receipt.
  expect(yield* h.run(intent)).toEqual(settled);
  expect(readFileSync(join(h.root, "activations"), "utf8")).toBe(`${workspaceId}:1\n`);
  expect(git(join(h.root, "crash-01jd8z4k"), "rev-parse", "crash")).toBe(intent.commit);
});

test.skipIf(process.platform === "win32")(
  "after SIGKILL a fresh target settles the same create only with its readiness proof, without repeating work",
  () => Effect.runPromise(Effect.scoped(interruptedCreate)),
  90_000,
);
