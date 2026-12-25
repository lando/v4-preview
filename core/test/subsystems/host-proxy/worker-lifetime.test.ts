import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { WorkerReady } from "@lando/engine/subsystems/host-proxy/worker-process";
import { AbsolutePath, AppPlan } from "@lando/sdk/schema";
import { Effect, Schema } from "effect";
import { makePlan } from "../../_support/host-proxy-open-fixtures.ts";

test.skipIf(process.platform === "win32").each(["app directory moves", "SIGTERM"] as const)(
  "detached worker exits cleanly when %s (#2167)",
  async (event) => {
    const root = await mkdtemp(join(tmpdir(), "lw-"));
    const appRoot = AbsolutePath.make(join(root, "checkout", "app"));
    const shim = join(root, "shim");
    const plan = { ...makePlan([], []), root: appRoot };
    const paths = {
      platform: process.platform,
      userConfRoot: join(root, "conf"),
      userCacheRoot: join(root, "cache"),
      userDataRoot: root,
      systemPluginRoot: join(root, "plugins"),
    };
    await mkdir(appRoot, { recursive: true });
    await writeFile(shim, "fixture");
    const proc = Bun.spawn(
      [process.execPath, resolve(import.meta.dir, "../../../bin/lando.ts"), "__internal:host-proxy-worker"],
      { detached: true, env: { ...process.env }, stdin: "pipe", stdout: "pipe", stderr: "pipe" },
    );
    try {
      await proc.stdin.write(
        JSON.stringify({
          app: { kind: "user", id: plan.id, root: appRoot },
          plan: Schema.encodeUnknownSync(AppPlan)(plan),
          paths,
          shimArtifactPath: shim,
          configDigest: "lifetime-test",
        }),
      );
      await proc.stdin.end();
      let ready = "";
      for await (const chunk of proc.stdout.pipeThrough(new TextDecoderStream())) {
        ready += chunk;
        if (ready.includes("\n")) break;
      }
      if (!ready.includes("\n"))
        throw new Error(`Worker failed to start: ${await new Response(proc.stderr).text()}`);
      Schema.decodeUnknownSync(Schema.fromJsonString(WorkerReady))(ready);

      switch (event) {
        case "app directory moves":
          await rename(join(root, "checkout"), join(root, "moved"));
          break;
        case "SIGTERM":
          proc.kill("SIGTERM");
          break;
      }

      const exit = await Effect.runPromise(
        Effect.promise(() => proc.exited).pipe(Effect.timeout("10 seconds")),
      );
      expect(exit).toBe(0);
    } finally {
      if (proc.exitCode === null) proc.kill("SIGKILL");
      await proc.exited;
      await rm(root, { recursive: true, force: true });
    }
  },
  30_000,
);
