import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runAppEvent } from "@lando/engine/operations/events";
import { withProjectEvents } from "@lando/engine/planner/effective-events";
import { requireProjectEvent } from "@lando/engine/project-approval/events";
import { EventCommandExecutor } from "@lando/engine/services/event-command-executor";
import * as BunProcessRunner from "@lando/engine/services/process-runner";
import { RedactionService, makeRedactionService } from "@lando/redaction/service";
import { RENDERER_CAPABILITIES_NONE } from "@lando/sdk/renderer";
import {
  AbsolutePath,
  AppId,
  type AppPlan,
  ProviderId,
  type RoutePlan,
  ServiceName,
  type ServicePlan,
} from "@lando/sdk/schema";
import {
  EnvironmentValueResolver,
  EventService,
  type EventServiceShape,
  ProcessRunner,
  Renderer,
  RouterService,
  RuntimeProviderRegistry,
  ShellRunner,
} from "@lando/sdk/services";
import {
  TestRouterService,
  makeAppPlanFixture,
  makeServicePlanFixture,
  makeTestRuntimeProviderRegistry,
} from "@lando/sdk/test";
import { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { Context, Effect, Layer, Queue, Stream } from "effect";
import { makeEventCommandExecutor } from "../../src/cli/event-command-executor.ts";
import { ownerOnlyFileAccess } from "../_support/private-file-access.ts";
import { approvedScriptFixtureLayer } from "../_support/project-approval.ts";
import { environmentResolverLayer } from "../_support/value-contracts.ts";

const providerId = ProviderId.make("test");
const webName = ServiceName.make("web");
const web: ServicePlan = makeServicePlanFixture({
  name: webName,
  type: "node",
  provider: providerId,
  artifact: { kind: "ref", ref: "node:22-alpine" },
  command: ["node", "server.js"],
});
const route: RoutePlan = {
  hostname: "applied.test",
  scheme: "https",
  service: webName,
  priority: 2,
  backend: { service: webName, port: 3000, protocol: "http" },
};

const plan = (root: string): AppPlan =>
  makeAppPlanFixture({
    id: AppId.make("event-script-route-facts"),
    name: "event-script-route-facts",
    slug: "event-script-route-facts",
    root: AbsolutePath.make(root),
    provider: providerId,
    services: { [webName]: web },
    routes: [route],
  });

const eventService: EventServiceShape = {
  publish: () => Effect.void,
  subscribe: () => Stream.empty,
  subscribeQueue: Effect.gen(function* () {
    const queue = yield* Queue.unbounded<never>();
    yield* Effect.addFinalizer(() => Queue.shutdown(queue));
    return queue;
  }),
  waitFor: () => Effect.never,
  subscribeWithHistory: () => Effect.never,
  waitForAny: () => Effect.never,
  query: () => Effect.succeed([]),
};

const harness = (root: string, onScript: (site: string | undefined) => void) => {
  const redaction = makeRedactionService();
  const runner = Effect.runSync(ProcessRunner.pipe(Effect.provide(BunProcessRunner.layer)));
  const environment = Effect.runSync(
    Effect.scoped(
      Effect.flatMap(Layer.build(environmentResolverLayer({}, redaction)), (built) =>
        Effect.succeed(Context.get(built, EnvironmentValueResolver)),
      ),
    ),
  );
  const router = TestRouterService;
  return {
    redaction,
    context: Context.make(Context.Service<unknown>("event-script-route-facts"), {}).pipe(
      Context.add(EventService, eventService),
      Context.add(
        Renderer,
        Renderer.of({
          id: "silent",
          capabilities: RENDERER_CAPABILITIES_NONE,
          message: { info: () => Effect.void, warn: () => Effect.void, error: () => Effect.void },
          output: { stdout: () => Effect.void, stderr: () => Effect.void, document: () => Effect.void },
        }),
      ),
      Context.add(RedactionService, redaction),
      Context.add(EnvironmentValueResolver, environment),
      Context.add(PrivateFileAccessService, ownerOnlyFileAccess),
      Context.add(ProcessRunner, runner),
      Context.add(
        ShellRunner,
        ShellRunner.of({
          exec: () => Effect.die("Unexpected shell execution"),
          run: () => Effect.die("Unexpected shell execution"),
          interactive: () => Effect.die("Unexpected interactive shell"),
          runScript: (_path, options) =>
            Effect.sync(() => {
              onScript(options?.env?.SITE);
              return { exitCode: 0, stdout: "", stderr: "" };
            }),
        }),
      ),
      Context.add(
        RouterService,
        RouterService.of({
          ...router,
          routeAuthorities: () =>
            Effect.succeed([{ hostname: route.hostname, scheme: "https" as const, port: 8443 }]),
        }),
      ),
      Context.add(
        RuntimeProviderRegistry,
        makeTestRuntimeProviderRegistry({
          list: Effect.succeed([providerId]),
          readAppliedPlanStrict: () => Effect.succeed(plan(root)),
        }),
      ),
    ),
  };
};

const script = ["# ---", "# env:", '#   SITE: "{{ services.web.url }}"', "# ---", "true", ""].join("\n");

const withApp = async (run: (root: string) => Promise<void>) => {
  const root = await mkdtemp(join(tmpdir(), "lando-event-script-route-"));
  try {
    await mkdir(join(root, ".lando/scripts"), { recursive: true });
    await writeFile(join(root, ".lando.yml"), "name: event-script-route-facts\n");
    await writeFile(join(root, ".lando/scripts/smoke.bun.sh"), script);
    await run(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
};

const runCanonical = async (
  root: string,
  event: "pre-start" | "post-start",
  onScript: (site: string | undefined) => void,
) => {
  const { context, redaction } = harness(root, onScript);
  const approvals = await Effect.runPromise(Effect.scoped(Layer.build(approvedScriptFixtureLayer(root))));
  const target = withProjectEvents(plan(root), {
    [event]: [{ command: "app:smoke", ignoreError: true }],
  });
  return Effect.runPromise(
    runAppEvent(target, event).pipe(
      Effect.provideService(
        EventCommandExecutor,
        makeEventCommandExecutor(Context.merge(context, approvals)),
      ),
      Effect.provide(context),
      Effect.provideService(RedactionService, redaction),
      Effect.provideService(requireProjectEvent, () => Effect.void),
      Effect.result,
    ),
  );
};

test("a canonical command: script step cannot be excused from an event-phase refusal", async () => {
  await withApp(async (root) => {
    // When
    const result = await runCanonical(root, "pre-start", () => {
      throw new Error("Unexpected host script dispatch");
    });
    // Then
    expect(result).toMatchObject({
      _tag: "Failure",
      failure: {
        _tag: "LandofileEventStepFailedError",
        kind: "command",
        outputTail: "",
        issues: [{ reason: "event-phase", path: ["env", "SITE"] }],
      },
    });
  });
});

test("a canonical command: script step resolves the applied route in a post-start step", async () => {
  await withApp(async (root) => {
    const sites: Array<string | undefined> = [];
    const result = await runCanonical(root, "post-start", (site) => sites.push(site));
    expect(result._tag).toBe("Success");
    expect(sites).toEqual(["https://applied.test:8443"]);
  });
});
