import { expect } from "bun:test";
import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { Effect, Schema } from "effect";
import type { GuideCase } from "../../../scripts/guides/guide-case.ts";

const GlobalStatus = Schema.Struct({
  result: Schema.Struct({
    services: Schema.Array(Schema.Struct({ service: Schema.String, status: Schema.String })),
  }),
});
const Leftovers = Schema.Struct({
  result: Schema.Struct({
    orphanedDataRoots: Schema.Array(Schema.Struct({ dataRoot: Schema.String, approval: Schema.String })),
  }),
});
const decodeLeftovers = Schema.decodeUnknownSync(Schema.fromJsonString(Leftovers));
const decodeStatus = Schema.decodeUnknownSync(Schema.fromJsonString(GlobalStatus));

export const cases: readonly GuideCase[] = [
  {
    id: "rebuild-after-removing-a-service",
    reason:
      "Rebuild removes the container of a service deleted from the global Landofile and keeps the other",
    tags: ["global", "lifecycle"],
    layer: "e2e",
    timeout: 180_000,
    run: (context) =>
      Effect.gen(function* () {
        const roots = join(context.testDir, "isolated");
        // Its own roots give this case its own global app, so it never touches the one in use here.
        // The podman provider shares the local engine; the managed provider would need another runtime.
        const env = {
          LANDO_PROVIDER: "podman",
          LANDO_USER_DATA_ROOT: join(roots, "data"),
          LANDO_USER_CONF_ROOT: join(roots, "conf"),
          LANDO_USER_CACHE_ROOT: join(roots, "cache"),
          LANDO_SYSTEM_PLUGIN_ROOT: join(roots, "system-plugins"),
        };
        const lando = Effect.fnUntraced(function* (command: string, overrides = {}) {
          const run = yield* context.runCli(`lando ${command} --format=json`, {
            env: { ...env, ...overrides },
          });
          expect(run.exitCode, `${command}\n${run.stderr}${run.stdout}`).toBe(0);
          return run.stdout.trimEnd();
        });
        const status = Effect.fnUntraced(function* () {
          const { services } = decodeStatus(yield* lando("global:status")).result;
          return Object.fromEntries(services.map((row) => [row.service, row.status]));
        });

        // Deleting the data root and reclaiming it also removes its shared network, which destroy keeps.
        yield* context.deferCleanup(
          [
            Effect.gen(function* () {
              const from = { LANDO_USER_DATA_ROOT: join(roots, "gc") };
              yield* Effect.promise(() => rm(env.LANDO_USER_DATA_ROOT, { recursive: true, force: true }));
              yield* Effect.promise(() => mkdir(from.LANDO_USER_DATA_ROOT, { recursive: true }));
              const orphan = Effect.map(lando("apps:gc", from), (stdout) =>
                decodeLeftovers(stdout).result.orphanedDataRoots.find(
                  (entry) => entry.dataRoot === env.LANDO_USER_DATA_ROOT,
                ),
              );
              const found = yield* orphan;
              if (found === undefined) return;
              yield* lando(`apps:gc --prune --approve ${found.approval}`, from);
              expect(yield* orphan).toBeUndefined();
            }),
          ],
          true,
        );
        // Without the bundled services nothing needs a router or a host port.
        yield* lando("global:disable --all");
        for (const service of ["kept", "removed"]) {
          yield* lando(`global:config set services.${service}.type compose`);
          yield* lando(`global:config set services.${service}.image busybox:1.37`);
          yield* lando(`global:config set services.${service}.command 'sleep infinity'`);
        }
        yield* lando("global:start");
        expect(yield* status()).toMatchObject({ kept: "running", removed: "running" });

        yield* lando("global:config unset services.removed");
        yield* lando("global:rebuild --yes");
        const rebuilt = yield* status();
        expect(rebuilt.kept).toBe("running");
        // An unconfigured service keeps a status row for as long as its container exists.
        expect(rebuilt).not.toHaveProperty("removed");

        // Destroy keeps the configuration and leaves nothing applied, so this rebuild is a first activation.
        yield* lando("global:destroy --yes");
        yield* lando("global:rebuild --yes");
        const fresh = yield* status();
        expect(fresh.kept).toBe("running");
        expect(fresh).not.toHaveProperty("removed");
      }),
  },
];
