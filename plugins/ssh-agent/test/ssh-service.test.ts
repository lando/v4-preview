import { beforeEach, expect, onTestFinished, spyOn, test } from "bun:test";
import { chmod, mkdir, mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeLandoPaths } from "@lando/paths";
import { GlobalAppError, SshError } from "@lando/sdk/errors";
import { AbsolutePath, AppId } from "@lando/sdk/schema";
import { GlobalAppService, PathsService, RuntimeProviderRegistry, SshService } from "@lando/sdk/services";
import { makeTestRuntimeProviderRegistry } from "@lando/sdk/test";
import { Effect, Result } from "effect";
import { layer as sshService } from "../src/ssh-service.ts";

const globalApp = {
  id: "global" as const,
  providerId: Effect.die("global provider resolution is unused"),
  root: Effect.succeed(AbsolutePath.make("/unused")),
  ensureRoot: Effect.void,
  paths: Effect.succeed({
    root: AbsolutePath.make("/unused"),
    distLandofile: AbsolutePath.make("/unused"),
    userLandofile: AbsolutePath.make("/unused"),
  }),
  ensureUserLandofile: Effect.succeed({ path: AbsolutePath.make("/unused"), created: false }),
  ensureRunning: (_services: ReadonlyArray<string>) => Effect.succeed([]),
  regenerateDist: () =>
    Effect.succeed({
      path: AbsolutePath.make("/unused"),
      status: "unchanged" as const,
      serviceIds: [] as ReadonlyArray<string>,
    }),
};

const registry = makeTestRuntimeProviderRegistry({
  select: () => Effect.die("unexpected provider selection"),
});

beforeEach(() => {
  const teardown = spyOn(registry, "resolveTeardownEvidence");
  onTestFinished(() => {
    try {
      expect(teardown).not.toHaveBeenCalled();
    } finally {
      teardown.mockRestore();
    }
  });
});

const setup = Effect.fnUntraced(
  function* (_userDataRoot: string) {
    const ssh = yield* SshService;
    return yield* ssh.setup({ force: false });
  },
  Effect.provide(sshService),
  (effect, userDataRoot) =>
    effect.pipe(
      Effect.provideService(PathsService, makeLandoPaths({ platform: "linux", userDataRoot, env: {} })),
    ),
  Effect.provideService(GlobalAppService, globalApp),
  Effect.provideService(RuntimeProviderRegistry, registry),
);

test("does not report a runtime volume before the global plan is applied", async () => {
  const socket = await Effect.runPromise(
    Effect.gen(function* () {
      const ssh = yield* SshService;
      return yield* ssh.getAgentSocket(AppId.make("demo"));
    }).pipe(
      Effect.provide(sshService),
      Effect.provideService(
        PathsService,
        makeLandoPaths({ platform: "linux", userDataRoot: "/isolated", env: {} }),
      ),
      Effect.provideService(GlobalAppService, globalApp),
      Effect.provideService(RuntimeProviderRegistry, registry),
    ),
  );
  expect(socket).toEqual({
    appId: AppId.make("demo"),
    socketPath: "/isolated/ssh/ssh-agent.sock",
  });
});

test("setup creates userDataRoot/ssh as mode 0700", async () => {
  // Given an empty data root.
  const root = await mkdtemp(join(tmpdir(), "ssh-dir-create-"));
  try {
    // When sidecar setup runs.
    await Effect.runPromise(setup(root));
    // Then the socket directory is private to the owner.
    expect((await stat(join(root, "ssh"))).mode & 0o777).toBe(0o700);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("setup reports the deepest cause when global service startup fails", async () => {
  // Given a global-app failure wrapping a tagged provider error and its underlying error.
  const root = await mkdtemp(join(tmpdir(), "ssh-setup-failure-"));
  const rootCause = new Error("container create: statfs /home/test/.ssh: no such file or directory");
  const cause = new GlobalAppError({
    message: "Unable to ensure global services are running.",
    cause: { _tag: "ServiceStartError", message: "container create failed with HTTP 500", cause: rootCause },
    remediation: "Run `lando doctor`, fix the reported issue, then retry the global operation.",
  });
  try {
    // When the real SSH service attempts setup.
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const ssh = yield* SshService;
        return yield* Effect.result(ssh.setup({ force: false }));
      }).pipe(
        Effect.provide(sshService),
        Effect.provideService(
          PathsService,
          makeLandoPaths({ platform: "linux", userDataRoot: root, env: {} }),
        ),
        Effect.provideService(RuntimeProviderRegistry, registry),
        Effect.provideService(GlobalAppService, {
          ...globalApp,
          ensureRunning: () => Effect.fail(cause),
        }),
      ),
    );
    // Then the SSH error retains the cause and names the specific provider failure.
    expect(Result.isFailure(result)).toBe(true);
    if (Result.isFailure(result)) {
      expect(result.failure).toBeInstanceOf(SshError);
      expect(result.failure.message).toBe(`SSH agent sidecar could not start: ${rootCause.message}`);
      expect(result.failure.sshId).toBe("sidecar");
      expect(result.failure.cause).toBe(cause);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("setup tightens a looser ssh directory to 0700", async () => {
  // Given a directory other users can traverse.
  const root = await mkdtemp(join(tmpdir(), "ssh-dir-loosen-"));
  const sshDir = join(root, "ssh");
  await mkdir(sshDir, { mode: 0o755 });
  await chmod(sshDir, 0o755);
  try {
    // When sidecar setup runs.
    await Effect.runPromise(setup(root));
    // Then group and other permissions are removed.
    expect((await stat(sshDir)).mode & 0o777).toBe(0o700);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("setup leaves a tighter ssh directory unchanged", async () => {
  // Given a directory with fewer owner permissions than 0700.
  const root = await mkdtemp(join(tmpdir(), "ssh-dir-tight-"));
  const sshDir = join(root, "ssh");
  await mkdir(sshDir, { mode: 0o700 });
  await chmod(sshDir, 0o600);
  try {
    // When sidecar setup runs.
    await Effect.runPromise(setup(root));
    // Then the tighter mode is preserved.
    expect((await stat(sshDir)).mode & 0o777).toBe(0o600);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
