import { expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadLandofileFile } from "@lando/landofile/service";
import { StateStore } from "@lando/sdk/services";
import { makeTestStateStore } from "@lando/state-store/testing";
import { Effect } from "effect";
import {
  admitProjectExposures,
  projectExposureApprovalLayer,
  requireProjectExposure,
} from "../../src/project-approval/exposure.ts";

test("review distinguishes ordinary bind mounts from external sources and privilege", async () => {
  const temp = await realpath(await mkdtemp(join(tmpdir(), "lando-approval-exposure-")));
  const appRoot = join(temp, "project");
  const outside = join(temp, "external-fixture");
  const file = join(appRoot, ".lando.yml");
  const link = join(appRoot, "selected-fixture");
  try {
    await mkdir(appRoot);
    await mkdir(outside);
    const syntheticStore = makeTestStateStore().service;
    const config = (source: string, privileged: boolean) =>
      [
        "name: approval-exposure-demo",
        "services:",
        "  web:",
        "    type: lando",
        `    privileged: ${privileged}`,
        "    mounts:",
        "      - type: bind",
        `        source: ${JSON.stringify(source)}`,
        "        target: /fixture",
        "        readOnly: true",
        "",
      ].join("\n");
    const verify = Effect.gen(function* () {
      const authorize = yield* requireProjectExposure;
      if (authorize === undefined) return yield* Effect.die("missing project exposure policy");
      yield* authorize({ landofile: yield* loadLandofileFile(file) });
    }).pipe(
      Effect.provide(projectExposureApprovalLayer()),
      Effect.provideService(StateStore, syntheticStore),
    );
    await Bun.write(file, config("./in-project-fixture", false));
    await Effect.runPromise(verify);
    await symlink(outside, link, "junction");
    await Bun.write(file, config("./selected-fixture", true));
    const refusal = await Effect.runPromise(Effect.flip(verify));
    expect(refusal._tag).toBe("HostApprovalRequiredError");
    await Effect.runPromise(
      Effect.flatMap(loadLandofileFile(file), admitProjectExposures).pipe(
        Effect.provideService(StateStore, syntheticStore),
      ),
    );
    await Effect.runPromise(verify);
    const changedSource = join(temp, "changed-fixture");
    await mkdir(changedSource);
    await rm(link);
    await symlink(changedSource, link, "junction");
    const changed = await Effect.runPromise(Effect.flip(verify));
    expect(changed._tag).toBe("HostApprovalRequiredError");
    if (changed._tag === "HostApprovalRequiredError") expect(changed.items[0]?.kind).toBe("bind-mount");
  } finally {
    await rm(temp, { force: true, recursive: true });
  }
});
