import { expect } from "bun:test";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { Effect, Schema } from "effect";
import { startGitHttpServer } from "../../../core/test/_support/git-http-server.ts";
import { createGitRepository } from "../../../core/test/_support/git-repository.ts";
import type { GuideCase } from "../../../scripts/guides/guide-case.ts";

const ORIGINAL = "services:\n  web:\n    type: php\n";
const CHANGED = "services:\n  web:\n    type: node\n";

const Lock = Schema.Struct({
  includes: Schema.Array(
    Schema.Struct({
      source: Schema.String,
      version: Schema.String,
      resolved: Schema.String,
      checksum: Schema.String,
    }),
  ),
});

export const cases: readonly GuideCase[] = [
  {
    id: "remote-include-tag-pin",
    reason:
      "A tag-pinned remote include stays on its locked commit after the tag moves upstream, and verify reports it ok.",
    tags: ["landofile", "includes", "lockfile", "remote"],
    layer: "scenario",
    timeout: 120_000,
    run: (context) =>
      Effect.gen(function* () {
        if (Bun.which("git") === null) return;
        const upstream = join(context.testDir, "upstream");
        yield* Effect.promise(() => mkdir(upstream, { recursive: true }));
        const repository = yield* Effect.promise(() =>
          createGitRepository(upstream, "remote.git", [
            { kind: "commit", message: "original", files: { "fragment.yml": ORIGINAL } },
            { kind: "git", args: ["tag", "-a", "v1", "-m", "annotated pin"] },
          ]),
        );
        const commit = repository.commits[0];
        expect(commit).toBeDefined();
        if (commit === undefined) return;
        const server = startGitHttpServer(upstream);
        yield* Effect.addFinalizer(() => Effect.promise(() => server.stop()));
        const url = server.url("remote.git");
        yield* Effect.promise(() =>
          Bun.write(
            join(context.testDir, ".lando.yml"),
            `name: remote-include-pin\nruntime: 4\nincludes:\n  - source: ${url}\n    path: fragment.yml\n    version: v1\n`,
          ),
        );
        // The fixture server is loopback only; keep host proxy settings out of the fetch.
        const env = {
          HTTP_PROXY: undefined,
          HTTPS_PROXY: undefined,
          ALL_PROXY: undefined,
          NO_PROXY: "127.0.0.1,localhost",
          GIT_TERMINAL_PROMPT: "0",
        };
        const run = (command: string, extraEnv: Record<string, string> = {}) =>
          context.runCli(command, { env: { ...env, ...extraEnv } });

        const updated = yield* run("lando app:includes:update --format=json");
        expect(updated.exitCode, updated.stdout + updated.stderr).toBe(0);
        const lockPath = join(context.testDir, ".lando.lock.yml");
        const lockBytes = yield* Effect.promise(() => Bun.file(lockPath).text());
        expect(Schema.decodeUnknownSync(Lock)(Bun.YAML.parse(lockBytes)).includes).toEqual([
          {
            source: `${url}/fragment.yml`,
            version: "v1",
            resolved: commit,
            checksum: new Bun.CryptoHasher("sha256").update(ORIGINAL).digest("hex"),
          },
        ]);

        const pinnedType = (stdout: string) => JSON.parse(stdout).result.landofile.services.web.type;
        const loaded = yield* run("lando app:config --format=json");
        expect(loaded.exitCode, loaded.stdout + loaded.stderr).toBe(0);
        expect(pinnedType(loaded.stdout)).toBe("php");

        // Move both the branch and the v1 tag upstream; the pin must not follow.
        yield* Effect.promise(() =>
          repository.advance([
            { kind: "commit", message: "move branch and tag", files: { "fragment.yml": CHANGED } },
            { kind: "git", args: ["tag", "-f", "-a", "v1", "-m", "moved"] },
          ]),
        );
        // Warm: the cached source serves the pinned fragment with no request.
        const requests = server.requests.length;
        const reloaded = yield* run("lando app:config --format=json");
        expect(reloaded.exitCode, reloaded.stdout + reloaded.stderr).toBe(0);
        expect(pinnedType(reloaded.stdout)).toBe("php");
        expect(server.requests).toHaveLength(requests);
        expect(yield* Effect.promise(() => Bun.file(lockPath).text())).toBe(lockBytes);

        // Cold: fresh roots leave no source cache to hit, so the load must
        // fetch again -- and the lockfile, not the moved tag, chooses what:
        // it wants the locked commit and still loads php, never node.
        const cold = yield* run("lando app:config --format=json", {
          LANDO_USER_CACHE_ROOT: join(context.testDir, "cold", "cache"),
          LANDO_USER_DATA_ROOT: join(context.testDir, "cold", "data"),
          LANDO_USER_CONF_ROOT: join(context.testDir, "cold", "config"),
        });
        expect(cold.exitCode, cold.stdout + cold.stderr).toBe(0);
        expect(pinnedType(cold.stdout)).toBe("php");
        const coldRequests = server.requests.slice(requests);
        expect(coldRequests.some((request) => request.fetch)).toBe(true);
        expect(coldRequests.flatMap((request) => request.wants)).toContain(commit);
        expect(yield* Effect.promise(() => Bun.file(lockPath).text())).toBe(lockBytes);

        const verified = yield* run("lando app:includes:verify --format=json");
        expect(verified.exitCode, verified.stdout + verified.stderr).toBe(0);
        expect(JSON.parse(verified.stdout).result).toMatchObject({
          ok: true,
          entries: [{ source: `${url}/fragment.yml`, status: "ok" }],
        });
      }),
  },
];
