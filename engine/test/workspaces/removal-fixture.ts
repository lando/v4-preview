import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { failureOutcomeFromCause } from "@lando/sdk/command-result";
import type { WorkspaceReceipt } from "@lando/sdk/schema";
import { ProcessRunner } from "@lando/sdk/services";
import { Effect, Exit, Stream } from "effect";
import {
  type RemovalPreview,
  type RemoveWorkspaceOptions,
  openLocalWorkspaces,
  whereAmI,
} from "../../src/workspaces/local.ts";
import { openWorkspaceTarget } from "../../src/workspaces/state.ts";
import { type LocalFixture, type LocalFixtureOptions, withLocalFixture } from "./local-adapters-fixture.ts";

export const workspace = "fix-cart";
export const claim = { cpus: 0.125, memoryBytes: 256 * 1024 ** 2 };

/** A person who agrees to exactly what the question names. */
const agree = (preview: RemovalPreview): Effect.Effect<readonly string[]> =>
  Effect.succeed([...preview.entries, ...preview.repositories]);

/** Something else that happens right before, or after, the first Git processes that `at` names. */
type Race = {
  readonly at: string;
  readonly run: () => Promise<unknown>;
  readonly times?: number;
  readonly after?: true;
};

type RemoveOptions = Partial<RemoveWorkspaceOptions> & {
  readonly race?: Race;
  readonly from?: string;
  readonly confirm?: typeof agree;
};

export type Refusal = {
  readonly _tag: string;
  readonly reason?: string;
  readonly message: string;
  readonly remediation: string;
  readonly items?: readonly string[];
  readonly receipt?: WorkspaceReceipt;
};

const racing = (runner: ProcessRunner["Service"], race: Race | undefined): ProcessRunner["Service"] => {
  let left = race?.times ?? 1;
  const around = (args: readonly string[], now: Race["after"]) =>
    Effect.suspend(() => {
      if (race === undefined || race.after !== now || left === 0 || !args.includes(race.at))
        return Effect.void;
      left -= 1;
      return Effect.promise(race.run);
    });
  return {
    ...runner,
    run: (request) =>
      around(request.args, undefined).pipe(
        Effect.andThen(runner.run(request)),
        Effect.tap(() => around(request.args, true)),
      ),
    streamWithExit: (request) =>
      Stream.unwrap(Effect.as(around(request.args, undefined), runner.streamWithExit(request))),
  };
};

export const removalContext = (fixture: LocalFixture, folder: string) => {
  const run = <A, E>(effect: Effect.Effect<A, E>) => Effect.runPromise(effect);
  const slug = folder.split(/[\\/]/u).at(-1);
  const remove = ({ from = fixture.projectRoot, confirm = agree, race, ...options }: RemoveOptions = {}) =>
    fixture.provide(
      Effect.gen(function* () {
        const local = yield* openLocalWorkspaces(yield* whereAmI(from));
        const { flags = [], requestId, workspace: selector } = options;
        return yield* local
          .remove(
            requestId === undefined
              ? { flags, workspace: selector ?? workspace }
              : { flags, requestId, ...(selector === undefined ? {} : { workspace: selector }) },
            confirm,
          )
          .pipe(Effect.provideService(ProcessRunner, racing(yield* ProcessRunner, race)));
      }),
    );
  return {
    fixture,
    folder,
    ref: `refs/lando/workspaces/${slug}`,
    remove,
    removed: (options?: RemoveOptions) => run(remove(options)),
    refused: async (options?: RemoveOptions): Promise<Refusal> => {
      const exit = await Effect.runPromiseExit(remove(options));
      if (Exit.isSuccess(exit)) throw new Error("The workspace was removed.");
      const { error, workspaceReceipt } = failureOutcomeFromCause(exit.cause);
      if (error === undefined || !("_tag" in Object(error))) throw error;
      return {
        ...(error as Refusal),
        message: String(Reflect.get(Object(error), "message")),
        ...(workspaceReceipt === undefined ? {} : { receipt: workspaceReceipt }),
      };
    },
    /** Runs the printed commands that are not Lando's own, the way a person would paste them. */
    paste: (remediation: string) => {
      const script = remediation
        .split("\n")
        .filter((line) => !line.startsWith("lando "))
        .join("\n");
      const result = Bun.spawnSync(["bash", "-ec", script], {
        cwd: fixture.projectRoot,
        env: {
          PATH: process.env.PATH ?? "",
          HOME: fixture.projectRoot,
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_AUTHOR_NAME: "Fixture",
          GIT_AUTHOR_EMAIL: "fixture@example.test",
          GIT_COMMITTER_NAME: "Fixture",
          GIT_COMMITTER_EMAIL: "fixture@example.test",
        },
      });
      if (!result.success) throw new Error(`${script}: ${result.stderr.toString()}`);
    },
    row: async () =>
      (
        await run(fixture.provide(Effect.flatMap(openWorkspaceTarget, (bucket) => bucket.get)))
      )?.workspaces.find(({ name }) => name === workspace),
    commit: async (content: string, file = "work") => {
      await writeFile(join(folder, file), content);
      fixture.git(folder, "add", "-A");
      fixture.git(folder, "commit", "-qm", content);
      return fixture.git(folder, "rev-parse", "HEAD");
    },
  };
};

export const withWorkspace = (
  options: LocalFixtureOptions & { readonly running?: boolean },
  body: (
    context: ReturnType<typeof removalContext> & {
      readonly local: Effect.Success<ReturnType<typeof openLocalWorkspaces>>;
    },
  ) => Promise<void>,
) =>
  withLocalFixture(
    { services: "  web:\n    type: nginx\n", routes: false, database: true, ...options },
    async (fixture) => {
      const local = await Effect.runPromise(
        fixture.provide(Effect.flatMap(whereAmI(fixture.projectRoot), openLocalWorkspaces)),
      );
      const { receipt } = await Effect.runPromise(
        fixture.provide(local.create({ name: workspace, ...claim })),
      );
      const folder = receipt.workspace?.directory;
      if (folder === undefined) throw new Error("The workspace has no folder.");
      if (options.running !== true) await Effect.runPromise(fixture.provide(local.stop({ workspace })));
      await body({ ...removalContext(fixture, folder), local });
    },
  );
