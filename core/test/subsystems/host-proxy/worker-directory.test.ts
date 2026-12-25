import { afterEach, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, rename, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Exit, Scope } from "effect";
import { watchWorkerDirectory } from "../../../src/cli/host-proxy/worker-directory.ts";

const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) {
    await chmod(root, 0o755).catch(() => undefined);
    await rm(root, { recursive: true, force: true });
  }
});

// The negative cases assert that nothing happens across many polls, which only a time window can show.
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const watched = async (options: { readonly missingPolls?: number } = {}) => {
  const root = await mkdtemp(join(tmpdir(), "lando-worker-dir-"));
  roots.push(root);
  const app = join(root, "checkout", "app");
  await mkdir(app, { recursive: true });
  let losses = 0;
  const lost = Promise.withResolvers<void>();
  const scope = Effect.runSync(Scope.make());
  Effect.runSync(
    Scope.provide(scope)(
      watchWorkerDirectory(
        app,
        () => {
          losses++;
          lost.resolve();
        },
        { intervalMs: 20, ...options },
      ),
    ),
  );
  return {
    root,
    app,
    lost: lost.promise,
    losses: () => losses,
    close: () => Effect.runSync(Scope.close(scope, Exit.void)),
  };
};

test("a directory moved away for good ends the session", async () => {
  const watch = await watched();
  try {
    await rename(join(watch.root, "checkout"), join(watch.root, "moved"));
    await watch.lost;
    expect(watch.losses()).toBeGreaterThan(0);
  } finally {
    watch.close();
  }
});

test("a directory that is missing only briefly keeps the session", async () => {
  // A 500 ms threshold leaves a wide margin over the ~25 ms outage on a loaded host.
  const watch = await watched({ missingPolls: 25 });
  try {
    await rename(join(watch.root, "checkout"), join(watch.root, "moved"));
    await sleep(25);
    await rename(join(watch.root, "moved"), join(watch.root, "checkout"));
    await sleep(300);
    expect(watch.losses()).toBe(0);
  } finally {
    watch.close();
  }
});

test("a directory replaced at the same path keeps the session", async () => {
  const watch = await watched();
  try {
    await rm(watch.app, { recursive: true });
    await mkdir(watch.app);
    await sleep(300);
    expect(watch.losses()).toBe(0);
  } finally {
    watch.close();
  }
});

test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
  "a stat that fails without proving the path is gone keeps the session",
  async () => {
    const watch = await watched();
    try {
      await chmod(join(watch.root, "checkout"), 0o000);
      await sleep(300);
      expect(watch.losses()).toBe(0);
    } finally {
      await chmod(join(watch.root, "checkout"), 0o755);
      watch.close();
    }
  },
);

test("closing the watch stops it", async () => {
  const watch = await watched();
  watch.close();
  await rename(join(watch.root, "checkout"), join(watch.root, "moved"));
  await sleep(300);
  expect(watch.losses()).toBe(0);
});
