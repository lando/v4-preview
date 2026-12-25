// allow: SIZE_OK — Required ownership-receipt scenario stays with existing deferred-receipt regressions in this owned test file.
import { afterEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { resolveOwnedExecutable } from "@lando/engine/install/owned-executable";
import { makeUpdateHandoff } from "@lando/engine/operations/update";
import { updateHandoffDir } from "@lando/paths";
import { AbsolutePath } from "@lando/sdk/schema";
import { StateStore, type StateStoreShape } from "@lando/sdk/services";
import * as StateStoreLayer from "@lando/state-store/service";
import { Effect, Result, Schema } from "effect";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

const isolatedStore = (live: StateStoreShape, dataRoot: AbsolutePath): StateStoreShape => ({
  ...live,
  open: (spec) => live.open({ ...spec, root: { path: dataRoot } }),
});

test("a protected deferred update receipt does not intercept the requested diagnostic", async () => {
  const root = await mkdtemp(join(tmpdir(), "lando-future-receipt-"));
  roots.push(root);
  const data = AbsolutePath.make(join(root, "data"));
  const dir = updateHandoffDir(data);
  const file = join(dir, "00000000-0000-0000-0000-000000000001.json");
  const bytes = JSON.stringify({ version: 99, writtenBy: "4.15.0", data: {} });
  await mkdir(dir, { recursive: true });
  await writeFile(file, bytes, { mode: 0o600 });

  const child = Bun.spawn([process.execPath, resolve("core/bin/lando.ts"), "meta:version", "--format=json"], {
    env: {
      ...process.env,
      LANDO_USER_DATA_ROOT: data,
      LANDO_USER_CACHE_ROOT: join(root, "cache"),
      LANDO_USER_CONF_ROOT: join(root, "config"),
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [exit, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);

  expect({ exit, stderr }).toEqual({ exit: 0, stderr: "" });
  expect(JSON.parse(stdout)).toMatchObject({ command: "meta:version", ok: true });
  expect(await Bun.file(file).text()).toBe(bytes);
});

test("detached helper persists an abort which the next real invocation surfaces once", async () => {
  const root = await mkdtemp(join(tmpdir(), "lando-deferred-receipt-"));
  roots.push(root);
  const cache = join(root, "cache");
  const data = Schema.decodeUnknownSync(AbsolutePath)(join(root, "data"));
  const live = await Effect.runPromise(StateStore.pipe(Effect.provide(StateStoreLayer.layer)));
  const isolated = isolatedStore(live, data);
  const handoff = makeUpdateHandoff(isolated);
  const token = await Effect.runPromise(
    handoff.saveDeferred({
      updatedCore: false,
      updatedPlugins: ["completed-plugin"],
      pluginResults: [
        {
          kind: "plugin",
          name: "completed-plugin",
          currentVersion: "1.0.0",
          targetVersion: "1.1.0",
          status: "update",
          reason: "selected",
        },
      ],
    }),
  );
  const executablePath = join(root, "lando.exe");
  const stagedBinaryPath = join(root, "candidate.exe");
  await writeFile(executablePath, "old");
  await writeFile(stagedBinaryPath, "new");
  await writeFile(join(root, "registry.json"), "corrupt");
  const requestPath = join(root, "request.json");
  await writeFile(
    requestPath,
    JSON.stringify({
      executablePath,
      stagedBinaryPath,
      backupPath: `${executablePath}.bak`,
      installRecordFile: join(root, "record.json"),
      attemptedVersion: "4.2.0",
      token,
      parentPid: 2147483647,
      precondition: { pluginsRoot: root, currentCoreVersion: "4.1.0", targetCoreVersion: "4.2.0" },
    }),
  );
  const env = {
    ...process.env,
    LANDO_UPDATE_HANDOFF_TOKEN: token,
    LANDO_USER_CACHE_ROOT: cache,
    LANDO_USER_DATA_ROOT: data,
    LANDO_USER_CONF_ROOT: join(root, "conf"),
  };
  const cli = resolve("core/bin/lando.ts");
  const helper = Bun.spawn([process.execPath, cli, "--lando-update-replacement", requestPath, token], {
    env,
    stdout: "ignore",
    stderr: "pipe",
  });
  const helperError = await new Response(helper.stderr).text();
  expect(await helper.exited).toBe(1);
  expect(helperError).toBe("");
  expect(await Bun.file(executablePath).text()).toBe("old");
  const invoke = async (argv: string[] = ["--version"], invocationEnv: NodeJS.ProcessEnv = env) => {
    const child = Bun.spawn([process.execPath, cli, ...argv], {
      env: invocationEnv,
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, exit] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    return { stdout, stderr, exit };
  };
  const receiptPath = join(updateHandoffDir(data), `${token}.json`);
  const before = await Bun.file(receiptPath).text();
  const dryRun = await invoke(["update", "--only=plugins", "--dry-run", "--format=json"]);
  expect(dryRun.exit).toBe(0);
  expect(await Bun.file(receiptPath).text()).toBe(before);
  // Skipping an ambiguous later layer would consume the receipt from the earlier data root.
  const conf = env.LANDO_USER_CONF_ROOT;
  await mkdir(join(conf, "config.d"), { recursive: true });
  await writeFile(join(conf, "config.yml"), `userDataRoot: ${JSON.stringify(data)}\n`);
  await writeFile(join(conf, "config.d", "roots.yml"), "userDataRoot: first\nuserDataRoot: second\n");
  const ambiguous = await invoke(["meta:version", "--format=json"], { ...env, LANDO_USER_DATA_ROOT: "" });
  expect(ambiguous.exit).toBe(0);
  expect(JSON.parse(ambiguous.stdout).command).toBe("meta:version");
  expect(await Bun.file(receiptPath).text()).toBe(before);
  const next = await invoke();
  expect(next.exit).toBe(1);
  expect(next.stdout).toContain("core: failed");
  expect(next.stdout).toContain("re-run lando update");
  expect(next.stdout).toContain("completed-plugin");
  const following = await invoke();
  expect(following.exit).toBe(0);
  expect(following.stderr).toBe("");
  expect(following.stdout).not.toContain("completed-plugin");
});

test("the next CLI run surfaces the helper's canonical ownership refusal", async () => {
  // Given a deferred request with no ownership record and an unrelated executable.
  const root = await mkdtemp(join(tmpdir(), "lando-deferred-ownership-"));
  roots.push(root);
  const cache = join(root, "cache");
  const data = Schema.decodeUnknownSync(AbsolutePath)(join(root, "data"));
  const live = await Effect.runPromise(StateStore.pipe(Effect.provide(StateStoreLayer.layer)));
  const handoff = makeUpdateHandoff(isolatedStore(live, data));
  const token = await Effect.runPromise(handoff.saveDeferred({ updatedCore: false, updatedPlugins: [] }));
  const executablePath = join(root, "lando.exe");
  const installRecordFile = join(root, "record.json");
  await writeFile(executablePath, "foreign");
  const expected = await Effect.runPromise(
    Effect.result(
      resolveOwnedExecutable({
        recordFile: installRecordFile,
        platform: "win32",
        destination: executablePath,
      }),
    ),
  );
  if (Result.isSuccess(expected)) throw new Error("Expected ownership refusal");
  const requestPath = join(root, "request.json");
  await writeFile(
    requestPath,
    JSON.stringify({
      executablePath,
      installRecordFile,
      stagedBinaryPath: join(root, "candidate.exe"),
      backupPath: `${executablePath}.bak`,
      attemptedVersion: "4.2.0",
      token,
      parentPid: 2147483647,
      precondition: { pluginsRoot: root, currentCoreVersion: "4.1.0", targetCoreVersion: "4.2.0" },
    }),
  );
  const env = {
    ...process.env,
    LANDO_USER_CACHE_ROOT: cache,
    LANDO_USER_DATA_ROOT: data,
    LANDO_USER_CONF_ROOT: join(root, "conf"),
  };
  const cli = resolve("core/bin/lando.ts");
  const helper = Bun.spawn([process.execPath, cli, "--lando-update-replacement", requestPath, token], {
    env,
    stdout: "ignore",
    stderr: "pipe",
  });
  await new Response(helper.stderr).text();
  expect(await helper.exited).toBe(1);
  // When the next invocation consumes the persisted receipt.
  const next = Bun.spawn([process.execPath, cli, "meta:version", "--format=json"], {
    env,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exit] = await Promise.all([
    new Response(next.stdout).text(),
    new Response(next.stderr).text(),
    next.exited,
  ]);
  // Then machine output preserves the ownership tag and the contract's remediation.
  expect(exit).toBe(1);
  expect(stderr).toBe("");
  expect(JSON.parse(stdout)).toMatchObject({
    result: {
      updatedCore: false,
      hasFailures: true,
      coreFailure: {
        tag: "InstallOwnershipError",
        message: expected.failure.message,
        remediation: expected.failure.remediation,
      },
    },
  });
  expect(await Bun.file(executablePath).text()).toBe("foreign");
});

test.each(["json", "yaml", "ndjson"])(
  "deferred failures survive a %s request until surfaced in a supported format",
  async (format) => {
    const root = await mkdtemp(join(tmpdir(), "lando-deferred-format-"));
    roots.push(root);
    const cache = join(root, "cache");
    const data = Schema.decodeUnknownSync(AbsolutePath)(join(root, "data"));
    const live = await Effect.runPromise(StateStore.pipe(Effect.provide(StateStoreLayer.layer)));
    const handoff = makeUpdateHandoff(isolatedStore(live, data));
    const token = await Effect.runPromise(
      handoff.saveDeferred({ updatedCore: false, updatedPlugins: ["completed"] }),
    );
    await Effect.runPromise(
      handoff.finishDeferred(token, {
        tag: "UpdatePermissionError",
        message: "Replacement aborted",
        remediation: "Retry update",
      }),
    );
    const invoke = async (requestedFormat: string) => {
      const child = Bun.spawn(
        [process.execPath, resolve("core/bin/lando.ts"), "meta:version", `--format=${requestedFormat}`],
        {
          env: {
            ...process.env,
            LANDO_USER_CACHE_ROOT: cache,
            LANDO_USER_DATA_ROOT: data,
            LANDO_USER_CONF_ROOT: join(root, "conf"),
          },
          stdout: "pipe",
          stderr: "pipe",
        },
      );
      const [stdout, stderr, exit] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ]);
      return { stdout, stderr, exit };
    };
    const receiptPath = join(updateHandoffDir(data), `${token}.json`);
    if (format === "ndjson") {
      const before = await Bun.file(receiptPath).text();
      const rejected = await invoke("ndjson");
      expect(rejected.exit).toBe(2);
      expect(rejected.stderr).toBe("");
      // An ndjson pre-command refusal is a stream result frame, not a bare envelope.
      expect(JSON.parse(rejected.stdout)).toMatchObject({
        _tag: "result",
        envelope: {
          ok: false,
          command: "meta:version",
          error: {
            _tag: "RendererSelectionError",
            message: 'meta:version does not support result format "ndjson". Allowed: text, json, yaml.',
          },
        },
      });
      expect(await Bun.file(receiptPath).text()).toBe(before);
    }
    const { stdout, stderr, exit } = await invoke(format === "ndjson" ? "json" : format);
    expect(exit).toBe(1);
    expect(stderr).toBe("");
    const envelope = Schema.decodeUnknownSync(Schema.Struct({ result: Schema.Unknown }))(
      format === "yaml" ? Bun.YAML.parse(stdout) : JSON.parse(stdout),
    );
    const result = envelope.result;
    expect(result).toMatchObject({
      updatedCore: false,
      hasFailures: true,
      updatedPlugins: ["completed"],
      coreFailure: { tag: "UpdatePermissionError" },
    });
    expect(await Bun.file(receiptPath).exists()).toBe(false);
  },
);

test.each(["missing", "malformed", "invalid-schema"])(
  "helper request %s failure finalizes the pending receipt",
  async (failure) => {
    const root = await mkdtemp(join(tmpdir(), "lando-deferred-early-failure-"));
    roots.push(root);
    const cache = join(root, "cache");
    const data = Schema.decodeUnknownSync(AbsolutePath)(join(root, "data"));
    const live = await Effect.runPromise(StateStore.pipe(Effect.provide(StateStoreLayer.layer)));
    const handoff = makeUpdateHandoff(isolatedStore(live, data));
    const token = await Effect.runPromise(
      handoff.saveDeferred({ updatedCore: false, updatedPlugins: ["completed"] }),
    );
    const binary = join(root, "lando.exe");
    await writeFile(binary, "old");
    const requestPath = join(root, "request.json");
    if (failure !== "missing") await writeFile(requestPath, failure === "malformed" ? "{" : "{}");
    const child = Bun.spawn(
      [process.execPath, resolve("core/bin/lando.ts"), "--lando-update-replacement", requestPath, token],
      {
        env: {
          ...process.env,
          LANDO_USER_CACHE_ROOT: cache,
          LANDO_USER_DATA_ROOT: data,
          LANDO_USER_CONF_ROOT: join(root, "conf"),
        },
        stdout: "ignore",
        stderr: "pipe",
      },
    );
    await new Response(child.stderr).text();
    expect(await child.exited).not.toBe(0);
    const receipt = await Effect.runPromise(handoff.consumeDeferred(token));
    expect(receipt).toMatchObject({
      updatedCore: false,
      hasFailures: true,
      updatedPlugins: ["completed"],
      coreFailure: { tag: "UpdatePermissionError" },
    });
    expect(await Bun.file(binary).text()).toBe("old");
  },
);

test("deferred receipts survive user cache deletion and are consumed exactly once", async () => {
  const root = await mkdtemp(join(tmpdir(), "lando-deferred-cache-clear-"));
  roots.push(root);
  const cache = join(root, "cache");
  const data = Schema.decodeUnknownSync(AbsolutePath)(join(root, "data"));
  await Bun.write(join(cache, "disposable"), "scratch");
  const live = await Effect.runPromise(StateStore.pipe(Effect.provide(StateStoreLayer.layer)));
  const handoff = makeUpdateHandoff(isolatedStore(live, data));
  const token = await Effect.runPromise(
    handoff.saveDeferred({ updatedCore: false, updatedPlugins: ["kept-plugin"] }),
  );
  await Effect.runPromise(
    handoff.finishDeferred(token, {
      tag: "UpdatePermissionError",
      message: "Replacement aborted",
      remediation: "Retry update",
    }),
  );
  const receiptPath = join(updateHandoffDir(data), `${token}.json`);
  await rm(cache, { recursive: true, force: true });

  const env = {
    ...process.env,
    LANDO_USER_CACHE_ROOT: cache,
    LANDO_USER_DATA_ROOT: data,
    LANDO_USER_CONF_ROOT: join(root, "conf"),
  };
  const cli = resolve("core/bin/lando.ts");
  const invoke = async () => {
    const child = Bun.spawn([process.execPath, cli, "meta:version", "--format=json"], {
      env,
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, exit] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    return { stdout, stderr, exit };
  };
  const first = await invoke();
  expect(first.exit).toBe(1);
  expect(first.stderr).toBe("");
  expect(JSON.parse(first.stdout)).toMatchObject({
    result: {
      updatedCore: false,
      hasFailures: true,
      updatedPlugins: ["kept-plugin"],
      coreFailure: { tag: "UpdatePermissionError" },
    },
  });
  expect(await Bun.file(receiptPath).exists()).toBe(false);
  const second = await invoke();
  expect(second.exit).toBe(0);
  expect(second.stdout).not.toContain("kept-plugin");
});
