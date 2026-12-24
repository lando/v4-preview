import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { openHostFile } from "@lando/data-mover/host-read";
import { loadLandofileFile } from "@lando/landofile/service";
import { RedactionService, makeRedactionService } from "@lando/redaction/service";
import { StateStore } from "@lando/sdk/services";
import { TestRuntimeProvider } from "@lando/sdk/test";
import { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { makeTestStateStore } from "@lando/state-store/testing";
import { Effect, Layer, Result } from "effect";
import { runAppEvent } from "../../src/operations/events.ts";
import * as PluginRegistryLayer from "../../src/plugins/registry.ts";
import { projectEventApprovalLayer } from "../../src/project-approval/events.ts";
import { admitProjectHostCode } from "../../src/project-approval/host-code.ts";
import { EventCommandExecutor } from "../../src/services/event-command-executor.ts";
import * as LandoEventService from "../../src/services/event-service.ts";
import { testEnvironmentResolverLayerFor } from "../environment-values.ts";
import { planApp } from "../plan-app.ts";
import { ownerOnlyFileAccess } from "../private-file-access.ts";

let temp = "";
let project = "";
beforeEach(async () => {
  temp = await realpath(await mkdtemp(join(tmpdir(), "lando-templated-file-")));
  project = join(temp, "project");
  await mkdir(join(project, "dumps"), { recursive: true });
  await mkdir(join(temp, "outside"));
  await mkdir(join(temp, "shared"));
  await writeFile(join(temp, "outside/a.sql"), "outside");
  await writeFile(join(temp, "secret.txt"), "secret");
});
afterEach(() => rm(temp, { recursive: true, force: true }));

type Approval = "app:trust" | "--trust-project" | "interactive yes";

/** Trusts the project, then changes it the way a container could, then runs its `post-start` step. */
const run = async (
  file: string,
  options: {
    readonly approval?: Approval;
    readonly command?: string;
    readonly step?: string;
    readonly change?: () => Promise<unknown>;
    readonly payload?: Readonly<Record<string, unknown>>;
  } = {},
) => {
  const landofile = join(project, ".lando.yml");
  await writeFile(
    landofile,
    `name: fixture
services:
  web:
    type: compose
    image: alpine:3.22
    home: false
    volumes:
      - ../shared:/shared
events:
  post-start:
    - command: ${options.command ?? "db:import"}
      for: [a.sql]
      args:
        file: ${JSON.stringify(file)}
${options.step ?? ""}`,
  );
  const { approval = "app:trust" } = options;
  const store = makeTestStateStore().service;
  const redaction = makeRedactionService();
  const resolver = testEnvironmentResolverLayerFor(redaction);
  const started: string[] = [];
  const read: string[] = [];
  const executor = EventCommandExecutor.of({
    run: ({ command, args }) =>
      Effect.gen(function* () {
        const path = resolve(project, String(args.file));
        started.push(command);
        if (command !== "db:export")
          read.push(
            yield* openHostFile(path).pipe(
              Effect.flatMap((bytes) => Effect.promise(() => new Response(bytes).text())),
              Effect.scoped,
            ),
          );
        return { exitCode: 0, stdout: "", stderr: "" };
      }),
  });
  const result = await Effect.runPromise(
    Effect.gen(function* () {
      const loaded = yield* loadLandofileFile(landofile);
      const plan = yield* planApp(
        { purpose: "create", landofile: loaded, providerCapabilities: TestRuntimeProvider.capabilities },
        PluginRegistryLayer.layer,
      );
      if (approval === "app:trust") yield* admitProjectHostCode(loaded);
      yield* Effect.promise(async () => options.change?.());
      return yield* runAppEvent(plan, "post-start", options.payload).pipe(
        Effect.provideService(EventCommandExecutor, executor),
        Effect.provide(
          Layer.mergeAll(
            resolver,
            LandoEventService.layer.pipe(Layer.provide(resolver)),
            Layer.succeed(PrivateFileAccessService, ownerOnlyFileAccess),
            Layer.succeed(RedactionService, redaction),
            projectEventApprovalLayer(
              approval === "--trust-project" ? project : undefined,
              approval === "interactive yes" ? () => Effect.succeed(true) : undefined,
            ),
          ),
        ),
        Effect.result,
      );
    }).pipe(Effect.provide(PluginRegistryLayer.layer), Effect.provideService(StateStore, store)),
  );
  return { started, read, error: Result.isFailure(result) ? result.failure : undefined };
};

const ran = (text: string) => ({ started: ["db:import"], read: [text], error: undefined });
const refused = (...message: readonly string[]) => ({
  started: [],
  read: [],
  error: expect.objectContaining({
    _tag: "LandofileEventStepFailedError",
    message: expect.stringMatching(new RegExp(message.map((part) => RegExp.escape(part)).join(".*"), "u")),
    remediation: expect.stringContaining("without an expression"),
  }),
});
const swapLink = () => symlink(join(temp, "secret.txt"), join(project, "dumps/a.sql"));

test("a templated path reads a file in the project", async () => {
  await writeFile(join(project, "dumps/a.sql"), "inside");
  expect(await run("dumps/{{ item }}")).toEqual(ran("inside"));
});

test("a templated path reads the outside file its approved text names", async () => {
  expect(await run("../outside/{{ item }}")).toEqual(ran("outside"));
});

test("a link outside the reach of containers is part of the outside path", async () => {
  await symlink(join(temp, "outside"), join(temp, "backups"));
  expect(await run("../backups/{{ item }}")).toEqual(ran("outside"));
});

test.each<Approval>(["app:trust", "--trust-project", "interactive yes"])(
  "%s for a templated path does not cover a link that takes it out of the project",
  async (approval) => {
    expect(await run("dumps/{{ item }}", { approval, change: swapLink })).toEqual(
      refused("dumps/a.sql", join(temp, "secret.txt")),
    );
  },
);

test.each(["db:seed", "db:export"])("%s refuses such a link before it starts", async (command) => {
  expect(await run("dumps/{{ item }}", { command, change: swapLink })).toEqual(
    refused("dumps/a.sql", join(temp, "secret.txt")),
  );
});

test("a dangling link is refused too, so an export cannot create its target", async () => {
  const change = () => symlink(join(temp, "new.sql"), join(project, "dumps/a.sql"));
  expect(await run("dumps/{{ item }}", { command: "db:export", change })).toEqual(
    refused("dumps/a.sql", join(temp, "new.sql")),
  );
});

test("an outside path that comes back through the project is refused when a link there leaves it", async () => {
  await symlink(join(project, "dumps"), join(temp, "backups"));
  expect(await run("../backups/{{ item }}", { change: swapLink })).toEqual(
    refused("../backups/a.sql", join(temp, "secret.txt")),
  );
});

test("a link in another folder the app mounts cannot pick the file", async () => {
  const change = () => symlink(join(temp, "secret.txt"), join(temp, "shared/a.sql"));
  expect(await run("../shared/{{ item }}", { change })).toEqual(
    refused("../shared/a.sql", join(temp, "secret.txt")),
  );
});

test("a file in another folder the app mounts is read", async () => {
  await writeFile(join(temp, "shared/a.sql"), "shared");
  expect(await run("../shared/{{ item }}")).toEqual(ran("shared"));
});

test("an outside path that the event payload picks is refused", async () => {
  expect(await run("../{{ event.plan.file }}", { payload: { plan: { file: "secret.txt" } } })).toEqual(
    refused("../secret.txt", join(temp, "secret.txt")),
  );
});

test("an outside path that the user's environment picks is read", async () => {
  process.env.LANDO_TEST_DUMPS = "outside";
  try {
    expect(await run("../{{ env.LANDO_TEST_DUMPS }}/{{ item }}")).toEqual(ran("outside"));
  } finally {
    delete process.env.LANDO_TEST_DUMPS;
  }
});

test("ignoreError does not hide the refusal", async () => {
  expect(
    await run("dumps/{{ item }}", { step: "      ignoreError: true\n", change: swapLink }),
  ).toMatchObject({ started: [], error: { _tag: "LandofileEventStepFailedError" } });
});
