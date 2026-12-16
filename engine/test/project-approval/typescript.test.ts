import { expect, test } from "bun:test";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { prepareLandofileSource } from "@lando/landofile/source";
import { StateStore } from "@lando/sdk/services";
import { makeTestStateStore } from "@lando/state-store/testing";
import { Effect, Layer } from "effect";
import { projectTypeScriptApprovalLayer } from "../../src/project-approval/typescript.ts";
import { layer as processRunnerLayer } from "../../src/services/process-runner.ts";

test("runtime TypeScript authorization denies by default and trusts the same reviewed source on rerun", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "lando-typescript-approval-")));
  const evaluator = `lando.test.project-evaluator.${crypto.randomUUID()}`;
  const spy = Symbol.for(evaluator);
  let evaluations = 0;
  Reflect.set(globalThis, spy, () => {
    evaluations++;
  });
  try {
    const file = join(root, ".lando.ts");
    const declarative = join(root, "declarative.yml");
    const dependency = join(root, "project-name.ts");
    await Bun.write(declarative, "name: declarative-project\n");
    await Bun.write(dependency, 'export const name = "approved-project";');
    await Bun.write(
      file,
      `import { name } from "./project-name.ts";
       export default () => {
         Reflect.get(globalThis, Symbol.for(${JSON.stringify(evaluator)}))();
         return { name };
       };`,
    );
    const deps = Layer.merge(processRunnerLayer, Layer.succeed(StateStore, makeTestStateStore().service));
    const run = (approve = false, path = file) =>
      prepareLandofileSource(path).pipe(
        Effect.provide(projectTypeScriptApprovalLayer(approve ? () => Effect.succeed(true) : undefined)),
        Effect.provide(deps),
      );
    expect((await Effect.runPromise(Effect.flip(run())))._tag).toBe("HostApprovalRequiredError");
    expect((await Effect.runPromise(run(false, declarative))).value).toEqual({ name: "declarative-project" });
    expect(evaluations).toBe(0);
    expect((await Effect.runPromise(run(true))).value).toEqual({ name: "approved-project" });
    expect((await Effect.runPromise(run())).value).toEqual({ name: "approved-project" });
    expect(evaluations).toBeGreaterThan(0);
    const approvedEvaluations = evaluations;
    await Bun.write(dependency, 'export const name = "changed-project";');
    expect((await Effect.runPromise(Effect.flip(run())))._tag).toBe("HostApprovalRequiredError");
    expect(evaluations).toBe(approvedEvaluations);
  } finally {
    Reflect.deleteProperty(globalThis, spy);
    await rm(root, { force: true, recursive: true });
  }
});
