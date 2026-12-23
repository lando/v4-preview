import { afterEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { privateMountsContainerDir, privateMountsDir, privateMountsOwnerDir } from "@lando/paths";
import { ProviderId, appIdentityKey } from "@lando/sdk/schema";
import { Effect } from "effect";
import { destroyApp, destroyAppAtRoot } from "../../src/operations/destroy.ts";
import { stopAppForTarget } from "../../src/operations/stop.ts";
import { makeHarness, plan } from "./destroy-progress-topology-support.ts";

const folders: string[] = [];
afterEach(async () => {
  for (const folder of folders.splice(0)) await rm(folder, { recursive: true, force: true });
});

const target = {
  plan,
  root: plan.root,
  app: { kind: "user" as const, id: plan.id, root: plan.root },
};

describe("private-mount cleanup on destroy and stop", () => {
  test.each([
    { label: "with volumes", volumes: true },
    { label: "with --keep-data (volumes: false)", volumes: false },
  ])("user destroy removes private mounts $label", async ({ volumes }) => {
    const harness = makeHarness();
    folders.push(harness.userDataRoot);
    const ownerKey = appIdentityKey("owner", plan.root);
    const landoCopy = join(
      privateMountsContainerDir(harness.userDataRoot, ownerKey, "lando", "web"),
      "copy-a",
    );
    const dockerCopy = join(
      privateMountsContainerDir(harness.userDataRoot, ownerKey, "docker", "web"),
      "copy-b",
    );
    await Bun.write(landoCopy, "secret-a");
    await Bun.write(dockerCopy, "secret-b");

    const result = await Effect.runPromise(
      destroyApp({ volumes, yes: true }, target).pipe(Effect.provide(harness.layer)),
    );
    expect(result.outcome).toBe("destroyed");
    expect(existsSync(privateMountsOwnerDir(harness.userDataRoot, ownerKey))).toBe(false);
  });

  test("stop keeps private mounts", async () => {
    const harness = makeHarness();
    folders.push(harness.userDataRoot);
    const ownerKey = appIdentityKey("owner", plan.root);
    const copy = join(privateMountsContainerDir(harness.userDataRoot, ownerKey, "lando", "web"), "copy-a");
    await Bun.write(copy, "kept-on-stop");

    await Effect.runPromise(stopAppForTarget({}, target).pipe(Effect.provide(harness.layer)));
    expect(existsSync(copy)).toBe(true);
  });

  test("provider-scoped destroy removes only that provider's private mounts", async () => {
    const harness = makeHarness();
    folders.push(harness.userDataRoot);
    const ownerKey = appIdentityKey("owner", plan.root);
    const landoCopy = join(
      privateMountsContainerDir(harness.userDataRoot, ownerKey, "lando", "web"),
      "copy-a",
    );
    const dockerCopy = join(
      privateMountsContainerDir(harness.userDataRoot, ownerKey, "docker", "web"),
      "copy-b",
    );
    await Bun.write(landoCopy, "lando-secret");
    await Bun.write(dockerCopy, "docker-secret");

    await Effect.runPromise(
      destroyApp({ providerId: ProviderId.make("lando"), yes: true }, target).pipe(
        Effect.provide(harness.layer),
      ),
    );
    expect(existsSync(landoCopy)).toBe(false);
    expect(existsSync(dockerCopy)).toBe(true);
  });

  test("destroy --root of a missing folder removes its private mounts", async () => {
    const harness = makeHarness();
    const temp = await realpath(await mkdtemp(join(tmpdir(), "lando-missing-root-")));
    folders.push(harness.userDataRoot, temp);
    const missingRoot = join(temp, "deleted-app");
    const ownerKey = appIdentityKey("owner", missingRoot);
    const copy = join(privateMountsContainerDir(harness.userDataRoot, ownerKey, "lando", "web"), "copy-a");
    await Bun.write(copy, "missing-root-secret");

    await Effect.runPromise(destroyAppAtRoot(missingRoot, { yes: true }).pipe(Effect.provide(harness.layer)));
    expect(existsSync(privateMountsOwnerDir(harness.userDataRoot, ownerKey))).toBe(false);
  });

  test.each([
    { kind: "container", kept: true },
    { kind: "volume", kept: false },
  ] as const)("a $kind left in place keeps the private mounts: $kept", async ({ kind, kept }) => {
    const harness = makeHarness({
      bringDownOutcome: {
        kind: "removed",
        containers: [],
        volumesRemoved: { data: 0, cache: 0 },
        skipped: [{ appId: plan.id, kind, resource: "test-destroy-left", reason: "left in place" }],
      },
    });
    folders.push(harness.userDataRoot);
    const ownerKey = appIdentityKey("owner", plan.root);
    const copy = join(privateMountsContainerDir(harness.userDataRoot, ownerKey, "lando", "web"), "copy-a");
    await Bun.write(copy, "still-bound");

    const result = await Effect.runPromise(
      destroyApp({ yes: true }, target).pipe(Effect.provide(harness.layer)),
    );
    expect(result.skipped).toHaveLength(1);
    expect(existsSync(copy)).toBe(kept);
  });

  test("a removal failure warns with LANDO_PRIVATE_MOUNTS_NOT_REMOVED and destroy still succeeds", async () => {
    const harness = makeHarness();
    folders.push(harness.userDataRoot);
    const ownerKey = appIdentityKey("owner", plan.root);
    await mkdir(harness.userDataRoot, { recursive: true });
    // Placing a file at private-mounts causes rm(<base>/<ownerKey>) to fail with ENOTDIR.
    await writeFile(privateMountsDir(harness.userDataRoot), "not-a-directory");
    const expectedPath = privateMountsOwnerDir(harness.userDataRoot, ownerKey);

    const result = await Effect.runPromise(
      destroyApp({ yes: true }, target).pipe(Effect.provide(harness.layer)),
    );
    expect(result.outcome).toBe("destroyed");
    const warnings = harness.events.filter(
      (event) => event._tag === "message.warn" && event.code === "LANDO_PRIVATE_MOUNTS_NOT_REMOVED",
    );
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatchObject({
      code: "LANDO_PRIVATE_MOUNTS_NOT_REMOVED",
      context: { path: expectedPath },
    });
  });
});
