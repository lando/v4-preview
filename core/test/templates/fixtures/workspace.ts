import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeLandoPaths } from "@lando/paths";
import { RedactionService } from "@lando/redaction/service";
import { createBufferedRendererIO, makePlainRenderer } from "@lando/renderer";
import {
  ConfigService,
  InteractionService,
  PathsService,
  ProcessRunner,
  Renderer,
} from "@lando/sdk/services";
import { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { makeTestStateStore } from "@lando/state-store/testing";
import { Effect, Layer } from "effect";
import * as HttpClient from "effect/http/HttpClient";
import { type TemplatePlanInput, acquire, locate, plan } from "../../../src/cli/templates/pipeline.ts";
import { makeInteractionService } from "../../../src/interaction/service.ts";
import { CliInvocation } from "../../../src/runtime/invocation-context.ts";
import { makeTestSecretStore } from "../../../src/testing/secret-store.ts";
import { ownerOnlyFileAccess } from "../../_support/private-file-access.ts";
import { admitRemote } from "./remote-plan.ts";

export async function setupWorkspace() {
  const base = await realpath(await mkdtemp(join(tmpdir(), "lando-add-pub-")));
  const project = join(base, "project");
  const starter = join(base, "starter");
  const dataRoot = join(base, "data");
  await mkdir(join(project, ".lando"), { recursive: true });
  await mkdir(join(starter, "files"), { recursive: true });
  await mkdir(dataRoot, { recursive: true });
  const paths = makeLandoPaths({
    userDataRoot: dataRoot,
    userConfRoot: join(base, "conf"),
    userCacheRoot: join(base, "cache"),
  });
  // Publication verifies each staged copy, so refusing one stops a run after the files before it landed.
  let failingStage: number | undefined;
  const privateFileAccess = {
    ...ownerOnlyFileAccess,
    verify: async (path: string) => {
      if (failingStage !== undefined && path.endsWith(`${failingStage}.stage`))
        throw new Error("The run stopped here.");
      await ownerOnlyFileAccess.verify(path);
    },
  };
  const layer = Layer.mergeAll(
    Layer.succeed(PathsService, paths),
    Layer.succeed(PrivateFileAccessService, privateFileAccess),
    makeTestStateStore().layer,
    makeTestSecretStore().layer,
    RedactionService.layer,
    Layer.succeed(InteractionService, makeInteractionService()),
    Layer.succeed(Renderer, makePlainRenderer(createBufferedRendererIO())),
    Layer.succeed(CliInvocation, {
      cwd: project,
      env: {},
      io: createBufferedRendererIO(),
      setExitCode: () => undefined,
    }),
    // Only a plugin install or a remote template reaches these.
    Layer.mock(ConfigService, {}),
    Layer.mock(ProcessRunner, {}),
    Layer.succeed(
      HttpClient.HttpClient,
      HttpClient.make(() => Effect.die(new Error("Unexpected HTTP request for a local template."))),
    ),
  );
  const planRun = Effect.fnUntraced(function* (
    cwd: string,
    input: Partial<TemplatePlanInput>,
    remote = false,
  ) {
    const located = yield* locate({
      operation: "create",
      commandId: "apps:create",
      caller: "native-cli",
      ref: starter,
    });
    const acquired = yield* acquire(located, { cwd, home: base, describing: false });
    const template = remote ? yield* admitRemote(starter) : acquired.template;
    return yield* plan(
      { ...acquired, template },
      {
        mode: "new",
        destination: undefined,
        name: undefined,
        picked: false,
        answers: {},
        interaction: { noPrompt: true, mode: "non-interactive", yes: true },
        approval: { yes: true, trust: false },
        dryRun: false,
        ...input,
      },
    );
  });
  return {
    base,
    site: join(base, "site"),
    project,
    starter,
    dataRoot,
    privateFileAccess,
    layer,
    planAdd: ({ cwd = project, ...input }: Partial<TemplatePlanInput> & { readonly cwd?: string }) =>
      planRun(cwd, { mode: "add", ...input }),
    planNew: (input: Partial<TemplatePlanInput> = {}, remote = false) =>
      planRun(base, { destination: "site", ...input }, remote),
    /** Stop a run once `count` of its files are published, which leaves its journal behind like a kill. */
    stopAfter: <A, E, R>(count: number, run: Effect.Effect<A, E, R>) =>
      Effect.acquireUseRelease(
        Effect.sync(() => {
          failingStage = count;
        }),
        () => run,
        () =>
          Effect.sync(() => {
            failingStage = undefined;
          }),
      ),
    [Symbol.asyncDispose]: () => rm(base, { recursive: true, force: true }),
  };
}
