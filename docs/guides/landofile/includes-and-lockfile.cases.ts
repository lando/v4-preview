import { expect } from "bun:test";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { Effect } from "effect";
import { startGitHttpServer } from "../../../core/test/_support/git-http-server.ts";
import { createGitRepository } from "../../../core/test/_support/git-repository.ts";
import type { GuideCase } from "../../../scripts/guides/guide-case.ts";

const PINNED = "services:\n  web:\n    type: php\n";
const MOVED = "services:\n  web:\n    type: node\n";

export const cases: readonly GuideCase[] = [
  {
    id: "remote-include-tag-pin",
    reason: "A moved upstream tag does not change a pinned load, with or without a cached source.",
    tags: ["landofile", "includes", "lockfile", "remote"],
    layer: "scenario",
    timeout: 120_000,
    run: (context) =>
      Effect.gen(function* () {
        const upstream = join(context.testDir, "upstream");
        const repository = yield* Effect.promise(async () => {
          await mkdir(upstream);
          return createGitRepository(upstream, "shared.git", [
            { kind: "commit", message: "original", files: { "php.yml": PINNED } },
            { kind: "git", args: ["tag", "-a", "v1", "-m", "v1"] },
          ]);
        });
        const server = yield* Effect.acquireRelease(
          Effect.sync(() => startGitHttpServer(upstream)),
          ({ stop }) => Effect.promise(stop),
        );
        const url = server.url("shared.git");
        const lockFile = Bun.file(join(context.testDir, ".lando.lock.yml"));
        yield* Effect.promise(() =>
          Bun.write(
            join(context.testDir, ".lando.yml"),
            `name: remote-include-pin\nincludes:\n  - source: ${url}\n    path: php.yml\n    version: v1\n`,
          ),
        );

        const run = Effect.fnUntraced(function* (command: string, env: Record<string, string> = {}) {
          const output = yield* context.runCli(`lando ${command} --format=json`, {
            env: { NO_PROXY: "127.0.0.1", no_proxy: "127.0.0.1", ...env },
          });
          expect(output.exitCode, output.stdout + output.stderr).toBe(0);
          return JSON.parse(output.stdout).result;
        });
        const expectPinnedLoad = Effect.fnUntraced(function* (env?: Record<string, string>) {
          expect((yield* run("app:config", env)).landofile.services.web.type).toBe("php");
          expect(yield* Effect.promise(() => lockFile.text())).toBe(lock);
        });

        yield* run("app:includes:update");
        const lock = yield* Effect.promise(() => lockFile.text());
        expect(Bun.YAML.parse(lock)).toMatchObject({
          includes: [{ source: `${url}/php.yml`, version: "v1", resolved: repository.commits[0] }],
        });

        yield* Effect.promise(() =>
          repository.advance([
            { kind: "commit", message: "moved", files: { "php.yml": MOVED } },
            { kind: "git", args: ["tag", "-f", "-a", "v1", "-m", "moved"] },
          ]),
        );

        const fetched = server.requests.length;
        yield* expectPinnedLoad();
        expect(server.requests).toHaveLength(fetched);

        // Fresh roots have no cached source, so this load fetches the pinned commit again.
        const cold = join(context.testDir, "cold");
        yield* expectPinnedLoad({
          LANDO_USER_CACHE_ROOT: join(cold, "cache"),
          LANDO_USER_DATA_ROOT: join(cold, "data"),
          LANDO_USER_CONF_ROOT: join(cold, "conf"),
        });
        const wants = server.requests.slice(fetched).flatMap((request) => request.wants);
        expect(new Set(wants)).toEqual(new Set(repository.commits));

        expect(yield* run("app:includes:verify")).toMatchObject({
          ok: true,
          entries: [{ source: `${url}/php.yml`, status: "ok" }],
        });
      }),
  },
];
