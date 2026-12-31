import { expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ExecutionSessionOptions } from "@lando/sdk/execution";
import { Effect, Schema } from "effect";
import { pinExecutionRoots } from "../../src/execution/roots.ts";

const decodeOptions = Schema.decodeUnknownSync(ExecutionSessionOptions);
const directoryLink = process.platform === "win32" ? "junction" : "dir";

async function fixture(run: (root: string) => Promise<void>) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "lando-execution-roots-")));
  try {
    await run(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

function open(
  workspaceRoot: string,
  sourceRoots: string[],
  mountRoots: string[] = [],
  allowAbsoluteMounts = false,
) {
  return pinExecutionRoots(
    decodeOptions({
      workspaceRoot,
      policy: { operations: [], sourceRoots, mountRoots, allowAbsoluteMounts },
    }),
  );
}

async function expectDenied(effect: Effect.Effect<unknown, { readonly _tag: "ExecutionPolicyError" }>) {
  const result = await Effect.runPromise(Effect.result(effect));
  expect(result).toMatchObject({ _tag: "Failure", failure: { _tag: "ExecutionPolicyError" } });
}

test("pins the canonical workspace and resolves independent source and mount grants", async () => {
  await fixture(async (root) => {
    const source = join(root, "source");
    const workspace = join(source, "workspace");
    const extraSource = join(root, "extra-source");
    const mount = join(root, "mount");
    const alias = join(source, "workspace-alias");
    const outsideAlias = join(root, "outside-alias");
    await mkdir(workspace, { recursive: true });
    await mkdir(extraSource);
    await mkdir(mount);
    await symlink(workspace, alias, directoryLink);
    await symlink(workspace, outsideAlias, directoryLink);

    const roots = await Effect.runPromise(open(alias, [source, extraSource], [mount], true));
    expect(roots.workspace).toBe(workspace);
    expect(await Effect.runPromise(roots.sourceDirectory(alias))).toBe(workspace);
    expect(await Effect.runPromise(roots.sourceDirectory(extraSource))).toBe(extraSource);
    expect(await Effect.runPromise(roots.absoluteMountDirectory(mount))).toBe(mount);
    await expectDenied(open(outsideAlias, [source]));
    await expectDenied(roots.sourceDirectory(outsideAlias));
    await expectDenied(roots.sourceDirectory(mount));
    await expectDenied(roots.absoluteMountDirectory(workspace));

    const disabled = await Effect.runPromise(open(workspace, [source], [mount]));
    await expectDenied(disabled.absoluteMountDirectory(mount));
  });
});

test("requires an existing workspace directory inside a canonical source grant", async () => {
  await fixture(async (root) => {
    const source = join(root, "source");
    const sibling = join(root, "source-other");
    const file = join(source, "file");
    const missing = join(source, "missing");
    const escapeLink = join(source, "escape");
    await mkdir(source);
    await mkdir(sibling);
    await writeFile(file, "");
    await symlink(sibling, escapeLink, directoryLink);

    for (const workspace of [sibling, file, missing, escapeLink])
      await expectDenied(open(workspace, [source]));
    await expectDenied(open(source, []));
    const roots = await Effect.runPromise(open(source, [source]));
    for (const path of [sibling, file, missing, escapeLink, "source"])
      await expectDenied(roots.sourceDirectory(path));
  });
});

test.skipIf(process.platform === "win32")(
  "uses physical containment for traversal after a symlink",
  async () => {
    await fixture(async (root) => {
      const workspace = join(root, "workspace");
      const nested = join(root, "external", "nested");
      const alias = join(workspace, "alias");
      await mkdir(workspace);
      await mkdir(nested, { recursive: true });
      await symlink(nested, alias, "dir");

      const roots = await Effect.runPromise(open(workspace, [workspace], [workspace], true));
      await expectDenied(roots.sourceDirectory(`${alias}/..`));
      await expectDenied(roots.absoluteMountDirectory(`${alias}/..`));
    });
  },
);

test("denies source and mount paths retargeted outside its grant after open", async () => {
  await fixture(async (root) => {
    const workspace = join(root, "workspace");
    const data = join(workspace, "data");
    const external = join(root, "external");
    const alias = join(workspace, "alias");
    await mkdir(data, { recursive: true });
    await mkdir(external);
    await symlink(data, alias, directoryLink);

    const roots = await Effect.runPromise(open(workspace, [workspace], [workspace], true));
    expect(await Effect.runPromise(roots.sourceDirectory(alias))).toBe(data);
    expect(await Effect.runPromise(roots.absoluteMountDirectory(alias))).toBe(data);
    await rm(alias);
    await symlink(external, alias, directoryLink);
    await expectDenied(roots.sourceDirectory(alias));
    await expectDenied(roots.absoluteMountDirectory(alias));
  });
});

test("rejects a replacement workspace at the same canonical path", async () => {
  await fixture(async (root) => {
    const workspace = join(root, "workspace");
    await mkdir(workspace);
    const roots = await Effect.runPromise(open(workspace, [workspace]));
    await Effect.runPromise(roots.revalidate);

    await rename(workspace, join(root, "original"));
    await expectDenied(roots.revalidate);
    await mkdir(workspace);
    await expectDenied(roots.revalidate);
    await expectDenied(roots.sourceDirectory(workspace));
  });
});

test("never grants a retargeted mount or a grant missing at open", async () => {
  await fixture(async (root) => {
    const workspace = join(root, "workspace");
    const original = join(root, "original");
    const replacement = join(root, "replacement");
    const alias = join(root, "alias");
    const missing = join(root, "missing");
    await mkdir(workspace);
    await mkdir(original);
    await mkdir(replacement);
    await symlink(original, alias, directoryLink);

    const roots = await Effect.runPromise(open(workspace, [workspace], [alias], true));
    expect(await Effect.runPromise(roots.absoluteMountDirectory(alias))).toBe(original);
    await rm(alias);
    await symlink(replacement, alias, directoryLink);
    await expectDenied(roots.absoluteMountDirectory(alias));
    await expectDenied(roots.absoluteMountDirectory(replacement));

    const opened = await Effect.runPromise(open(workspace, [workspace, missing], [original, missing], true));
    await expectDenied(opened.sourceDirectory(missing));
    await expectDenied(opened.absoluteMountDirectory(missing));
    await mkdir(missing);
    expect(await Effect.runPromise(opened.sourceDirectory(workspace))).toBe(workspace);
    expect(await Effect.runPromise(opened.absoluteMountDirectory(original))).toBe(original);
    await expectDenied(opened.sourceDirectory(missing));
    await expectDenied(opened.absoluteMountDirectory(missing));
  });
});

test("pending mount checks cannot gain permission from changes to the decoded policy", async () => {
  await fixture(async (root) => {
    for (const allowAbsoluteMounts of [false, true]) {
      const options = decodeOptions({
        workspaceRoot: root,
        policy: {
          operations: [],
          sourceRoots: [root],
          mountRoots: allowAbsoluteMounts ? [] : [root],
          allowAbsoluteMounts,
        },
      });
      const pending = pinExecutionRoots(options);
      Object.assign(options.policy, { allowAbsoluteMounts: true, mountRoots: [root] });
      const roots = await Effect.runPromise(pending);
      await expectDenied(roots.absoluteMountDirectory(root));
    }
  });
});

test("a different canonical directory with a case-only name change is not a grant", async () => {
  await fixture(async (root) => {
    const grant = join(root, "Source");
    const sibling = join(root, "source");
    await mkdir(grant);
    await mkdir(sibling, { recursive: true });
    const roots = await Effect.runPromise(open(grant, [grant], [grant], true));
    const alias = join(grant, "alias");
    await symlink(sibling, alias, directoryLink);
    if ((await realpath(alias)) === roots.workspace) {
      expect(await Effect.runPromise(roots.sourceDirectory(alias))).toBe(roots.workspace);
      return;
    }
    await expectDenied(roots.sourceDirectory(alias));
    await expectDenied(roots.absoluteMountDirectory(alias));
  });
});
