import { expect, test } from "bun:test";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { makeManagedFileBatches } from "@lando/managed-file/batch";
import { Effect } from "effect";
import { setupWorkspace } from "./fixtures/workspace.ts";

test.each([
  ["a merge target changed", "package.json", '{"name":"changed"}\n'],
  ["a layer it only read changed", ".lando.dist.yml", "tooling:\n  ping:\n    service: :host\n    cmd: id\n"],
  ["an absent layer appeared", ".lando.local.yml", "tooling:\n  ping:\n    service: :host\n    cmd: id\n"],
  ["an included file changed", ".lando/base.yml", "tooling:\n  ping:\n    service: :host\n    cmd: id\n"],
  ["a file it leaves unchanged was edited", "same.txt", "mine\n"],
])("add mode writes nothing when %s between plan and apply", async (_reason, path, changed) => {
  await using ws = await setupWorkspace();
  const landofile = "name: demo\nruntime: 4\nincludes:\n  - .lando/base.yml\n";
  await writeFile(join(ws.project, ".lando.yml"), landofile);
  await writeFile(join(ws.project, ".lando.dist.yml"), "services:\n  web:\n    type: node:22\n");
  await writeFile(join(ws.project, ".lando/base.yml"), "services:\n  cache:\n    type: redis:7\n");
  await writeFile(join(ws.project, "package.json"), '{"name":"demo"}\n');
  await writeFile(
    join(ws.starter, "template.yml"),
    `id: starter
title: Starter
description: Race check
version: 1.0.0
target: existing
merges:
  - path: package.json
    format: json
    set:
      scripts:
        check: ok
lando:
  fragment:
    tooling:
      status:
        service: web
        cmd: echo ok
`,
  );
  await writeFile(join(ws.starter, "files", "added.txt"), "hello\n");
  await writeFile(join(ws.starter, "files", "same.txt"), "same\n");
  await writeFile(join(ws.project, "same.txt"), "same\n");

  const run = await Effect.runPromise(
    Effect.gen(function* () {
      const planned = yield* ws.planAdd({ dryRun: false });
      yield* Effect.promise(() => writeFile(join(ws.project, path), changed));
      return yield* Effect.result(planned.apply);
    }).pipe(Effect.scoped, Effect.provide(ws.layer)),
  );
  expect(run).toMatchObject({ _tag: "Failure", failure: { _tag: "TemplateConflictError" } });
  expect(await readFile(join(ws.project, path), "utf8")).toBe(changed);
  expect(await readFile(join(ws.project, ".lando.yml"), "utf8")).toBe(landofile);
  for (const created of ["added.txt", ".lando/starter.yml"])
    await expect(readFile(join(ws.project, created), "utf8")).rejects.toMatchObject({ code: "ENOENT" });
});

test("add mode reports a pending committing batch on --dry-run and recovers it on a real run", async () => {
  await using ws = await setupWorkspace();
  await writeFile(join(ws.project, ".lando.yml"), "name: demo\nruntime: 4\n");
  await writeFile(
    join(ws.starter, "template.yml"),
    `id: starter
title: Starter
description: Recovery check
version: 1.0.0
target: existing
`,
  );
  await writeFile(join(ws.starter, "files", "second.txt"), "second\n");

  const interrupted = makeManagedFileBatches({
    journalRoot: () => ws.dataRoot,
    privateFileAccess: ws.privateFileAccess,
    backupRetention: "transaction",
    checkpoint: (point, index) =>
      point === "after-mutation" && index === 0 ? Effect.fail("interrupted") : Effect.void,
  });
  const interruptedResult = await Effect.runPromise(
    Effect.result(
      interrupted.run({
        appRoot: ws.project,
        operations: [
          { kind: "create", path: "first-a.txt", content: "a\n" },
          { kind: "create", path: "first-b.txt", content: "b\n" },
        ],
      }),
    ),
  );
  expect(interruptedResult._tag).toBe("Failure");
  await expect(readFile(join(ws.project, "first-b.txt"), "utf8")).rejects.toMatchObject({ code: "ENOENT" });

  const dryRunResult = await Effect.runPromise(
    ws.planAdd({ dryRun: true }).pipe(Effect.result, Effect.scoped, Effect.provide(ws.layer)),
  );
  expect(dryRunResult).toMatchObject({
    _tag: "Failure",
    failure: {
      _tag: "TemplateConflictError",
      remediation: expect.stringContaining("--dry-run"),
    },
  });
  await expect(readFile(join(ws.project, "first-b.txt"), "utf8")).rejects.toMatchObject({ code: "ENOENT" });

  const realRun = await Effect.runPromise(
    Effect.gen(function* () {
      const planned = yield* ws.planAdd({ dryRun: false });
      return yield* planned.apply;
    }).pipe(Effect.scoped, Effect.provide(ws.layer)),
  );
  expect(realRun.status).toBe("created");
  expect(await readFile(join(ws.project, "first-b.txt"), "utf8")).toBe("b\n");
  expect(await readFile(join(ws.project, "second.txt"), "utf8")).toBe("second\n");
});
