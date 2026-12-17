import { expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { prepareLandofileSource } from "@lando/landofile/source";
import { AuthorizeProjectTypeScript } from "@lando/landofile/typescript-approval-content";
import { ProcessRunner, StateStore } from "@lando/sdk/services";
import { makeTestStateStore } from "@lando/state-store/testing";
import { Effect, Layer } from "effect";
import { pinProjectApprovalRoot } from "../../src/project-approval/authorize.ts";
import { withScratchTypeScriptApproval } from "../../src/project-approval/scratch-typescript.ts";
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
    expect((await Effect.runPromise(Effect.flip(prepareLandofileSource(file))))._tag).toBe(
      "HostApprovalRequiredError",
    );
    expect((await Effect.runPromise(Effect.flip(run())))._tag).toBe("HostApprovalRequiredError");
    expect((await Effect.runPromise(run(false, declarative))).value).toEqual({ name: "declarative-project" });
    expect(evaluations).toBe(0);
    const originalGraph = await Effect.runPromise(
      Effect.gen(function* () {
        const authorize = yield* AuthorizeProjectTypeScript;
        if (authorize === undefined) return yield* Effect.die("Test expected project approval service");
        return yield* prepareLandofileSource(file).pipe(
          Effect.provideService(AuthorizeProjectTypeScript, (appRoot, source) =>
            authorize(appRoot, source).pipe(
              Effect.tap(() =>
                Effect.promise(() => Bun.write(dependency, 'export const name = "edited-dependency";')),
              ),
            ),
          ),
        );
      }).pipe(
        Effect.provide(projectTypeScriptApprovalLayer(() => Effect.succeed(true))),
        Effect.provide(deps),
      ),
    );
    expect(originalGraph.value).toEqual({ name: "approved-project" });
    expect((await Effect.runPromise(Effect.flip(run())))._tag).toBe("HostApprovalRequiredError");
    expect(evaluations).toBe(1);
    const source = `export default () => {
      Reflect.get(globalThis, Symbol.for(${JSON.stringify(evaluator)}))();
      return { name: "approved-project" };
    };`;
    await Bun.write(file, source);
    expect((await Effect.runPromise(Effect.flip(prepareLandofileSource(file))))._tag).toBe(
      "HostApprovalRequiredError",
    );
    expect((await Effect.runPromise(Effect.flip(run())))._tag).toBe("HostApprovalRequiredError");
    expect(evaluations).toBe(1);
    expect((await Effect.runPromise(run(true))).value).toEqual({ name: "approved-project" });
    expect((await Effect.runPromise(run())).value).toEqual({ name: "approved-project" });
    expect(evaluations).toBeGreaterThan(0);
    const approvedEvaluations = evaluations;
    await Bun.write(file, 'export default { name: "changed-project" };');
    expect((await Effect.runPromise(Effect.flip(run())))._tag).toBe("HostApprovalRequiredError");
    expect(evaluations).toBe(approvedEvaluations);
    await Bun.write(file, source);
    const snapshot = await Effect.runPromise(
      prepareLandofileSource(file).pipe(
        Effect.provideService(AuthorizeProjectTypeScript, () =>
          Effect.promise(async () => {
            await Bun.write(file, 'export default { name: "changed-after-approval" };');
            return source;
          }),
        ),
      ),
    );
    expect(snapshot.value).toEqual({ name: "approved-project" });
    expect(evaluations).toBe(approvedEvaluations + 1);
  } finally {
    Reflect.deleteProperty(globalThis, spy);
    await rm(root, { force: true, recursive: true });
  }
});

test("a full fork uses source approval only for the pinned copy of the same TypeScript inputs", async () => {
  const fixture = await realpath(await mkdtemp(join(tmpdir(), "lando-scratch-typescript-approval-")));
  try {
    const sourceRoot = join(fixture, "source");
    const copiedRoot = join(fixture, "copy");
    await Promise.all([mkdir(sourceRoot), mkdir(copiedRoot)]);
    const original = join(sourceRoot, ".lando.ts");
    const copied = join(copiedRoot, ".lando.ts");
    const dependency = join(copiedRoot, "project-name.ts");
    for (const root of [sourceRoot, copiedRoot]) {
      await Bun.write(
        join(root, ".lando.ts"),
        'import { name } from "./project-name.ts"; export default { name };',
      );
      await Bun.write(join(root, "project-name.ts"), 'export const name = "approved-copy";');
    }
    const sourcePin = await pinProjectApprovalRoot(sourceRoot);
    const copiedPin = await pinProjectApprovalRoot(copiedRoot);
    const deps = Layer.merge(processRunnerLayer, Layer.succeed(StateStore, makeTestStateStore().service));
    const fork = Effect.gen(function* () {
      const runner = yield* ProcessRunner;
      return yield* withScratchTypeScriptApproval(
        { sourceRoot, copiedRoot, sourcePin, copiedPin, sourceFiles: [original], runner },
        prepareLandofileSource(copied),
      );
    }).pipe(Effect.provide(projectTypeScriptApprovalLayer()), Effect.provide(deps));

    expect((await Effect.runPromise(Effect.flip(fork)))._tag).toBe("HostApprovalRequiredError");
    await Effect.runPromise(
      prepareLandofileSource(original).pipe(
        Effect.provide(projectTypeScriptApprovalLayer(() => Effect.succeed(true))),
        Effect.provide(deps),
      ),
    );
    expect((await Effect.runPromise(fork)).value).toEqual({ name: "approved-copy" });
    await Bun.write(dependency, 'export const name = "changed-copy";');
    expect((await Effect.runPromise(Effect.flip(fork)))._tag).toBe("HostApprovalRequiredError");
    expect(
      (
        await Effect.runPromise(
          Effect.flip(
            prepareLandofileSource(copied).pipe(
              Effect.provide(projectTypeScriptApprovalLayer()),
              Effect.provide(deps),
            ),
          ),
        )
      )._tag,
    ).toBe("HostApprovalRequiredError");
  } finally {
    await rm(fixture, { recursive: true, force: true });
  }
});
