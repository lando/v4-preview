import { expect } from "bun:test";
import { join, resolve } from "node:path";
import { Effect } from "effect";
import type { GuideCase } from "../../../scripts/guides/guide-case.ts";

const compiledLando = resolve(
  process.env.LANDO_SCENARIO_E2E_BINARY ?? join(import.meta.dirname, "../../../core/dist/lando"),
);

export const cases: readonly GuideCase[] = [
  {
    id: "host-password-word-keeps-archive-bytes",
    reason:
      "A host DB_PASSWORD=root is too weak to mask, so a tar archive streamed to a file arrives byte-identical and lists.",
    tags: ["exec", "redaction"],
    layer: "e2e",
    timeout: 300_000,
    run: (context) =>
      Effect.gen(function* () {
        const app = yield* context.fixtures.use("exec-restart");
        const landofile = join(app, ".lando.yml");
        yield* Effect.promise(async () => {
          const authored = await Bun.file(landofile).text();
          await Bun.write(
            landofile,
            authored.replace("name: exec-restart", `name: exec-archive-${crypto.randomUUID()}`),
          );
        });
        yield* Effect.addFinalizer(() =>
          context.runCli("lando destroy --volumes --yes --format=json").pipe(
            Effect.tap((run) => Effect.sync(() => expect(run.exitCode, run.stderr).toBe(0))),
            Effect.orDie,
          ),
        );
        const started = yield* context.runCli("lando start --format=json");
        expect(started.exitCode, started.stderr).toBe(0);

        const packed = yield* context.runCli([
          "exec",
          "worker",
          "--",
          "sh",
          "-c",
          "mkdir -p /tmp/a && echo 'user root owns root' > /tmp/a/root.txt && tar -cf /tmp/a.tar -C /tmp a && sha256sum /tmp/a.tar",
        ]);
        expect(packed.exitCode, packed.stderr).toBe(0);
        const expected = packed.stdout.trim().split(/\s+/u)[0];
        expect(expected).toMatch(/^[0-9a-f]{64}$/u);

        // `runCli` decodes stdout as text, so the archive goes straight from the child to a file.
        const archive = join(context.testDir, "a.tar");
        const streamed = yield* Effect.promise(async () => {
          const child = Bun.spawn({
            cmd: [compiledLando, "exec", "worker", "--", "cat", "/tmp/a.tar"],
            cwd: app,
            env: { ...process.env, DB_PASSWORD: "root" },
            stdin: "ignore",
            stdout: Bun.file(archive),
            stderr: "pipe",
          });
          const stderr = await new Response(child.stderr).text();
          return { exitCode: await child.exited, stderr };
        });
        expect(streamed.exitCode, streamed.stderr).toBe(0);

        const bytes = Buffer.from(yield* Effect.promise(() => Bun.file(archive).arrayBuffer()));
        expect(bytes.includes("root")).toBe(true);
        expect(bytes.includes("[redacted]")).toBe(false);
        expect(new Bun.CryptoHasher("sha256").update(bytes).digest("hex")).toBe(expected ?? "");

        const listed = Bun.spawnSync(["tar", "-tf", archive]);
        expect(listed.exitCode, listed.stderr.toString()).toBe(0);
        expect(listed.stdout.toString()).toContain("a/root.txt");
      }),
  },
];
