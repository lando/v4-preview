import { expect, test } from "bun:test";
import { readFile, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { WorkspaceNotStartedError, WorkspaceRequestError } from "@lando/sdk/errors";
import { Effect } from "effect";
import { builder, create, lost, onDisk, settled, succeed, unexpected } from "./client-fixture.ts";

test(
  "recorded reads and unknown retries do not create either ledger",
  onDisk(({ open, path }) =>
    Effect.gen(function* () {
      const client = yield* open();
      expect(yield* client.list).toEqual([]);
      expect(
        yield* Effect.flip(client.mutate({ method: "create", requestId: "absent" }, unexpected)),
      ).toMatchObject({
        reason: "unknown-request",
      });
      for (const file of [path, join(dirname(path), "target.json")]) {
        expect(yield* Effect.promise(() => Bun.file(file).exists())).toBe(false);
      }
    }),
  ),
);

test(
  "a settled over-budget status after a lost create releases the pending name across restart",
  onDisk(({ open }) =>
    Effect.gen(function* () {
      const client = yield* open();
      yield* Effect.flip(client.mutate(create, lost));
      yield* client.status(create.name, ({ workspaceId, requestId }) => {
        if (!requestId) return Effect.die("missing pending create");
        return Effect.succeed({
          workspaceId,
          pending: {
            requestId,
            method: "create" as const,
            delivery: "settled" as const,
            outcome: "over-budget",
          },
          next: [],
        });
      });
      const reopened = yield* open();
      expect(yield* reopened.list).toEqual([]);
      yield* reopened.mutate(create, succeed);
      expect(yield* reopened.list).toMatchObject([{ name: create.name, state: "running" }]);
    }),
  ),
);

for (const foreign of [{ project: "other_project" }, { machine: "other_machine" }]) {
  test(
    `a wrong ${Object.keys(foreign)[0]} on a receipt or status cannot settle a pending create`,
    onDisk(({ open }) =>
      Effect.gen(function* () {
        const client = yield* open();
        const protocol = { _tag: "WorkspaceMachineError", reason: "protocol" };
        const failed = yield* Effect.flip(
          client.mutate(create, (intent) => Effect.succeed(settled(intent, foreign))),
        );
        expect(failed).toMatchObject(protocol);
        const row = (yield* client.list)[0];
        if (!row) return yield* Effect.die("missing pending row");
        const {
          pendingRequests: [pending],
          ...info
        } = row;
        if (!pending) return yield* Effect.die("missing pending create");
        const { requestId } = pending;
        const workspace = { ...info, ...foreign, state: "running" as const, generation: 1 };
        const status = yield* Effect.flip(
          client.status(create.name, ({ workspaceId }) =>
            Effect.succeed({
              workspaceId,
              workspace,
              pending: {
                requestId,
                method: "create" as const,
                delivery: "settled" as const,
                outcome: "success",
              },
              next: [],
            }),
          ),
        );
        expect(status).toMatchObject(protocol);
        const removed = yield* Effect.flip(
          client.status(create.name, ({ workspaceId }) =>
            Effect.fail(
              new WorkspaceRequestError({
                reason: "removed",
                message: "removed",
                remediation: "check status",
                context: {
                  receipt: {
                    workspaceId,
                    requestId,
                    method: "create",
                    delivery: "settled",
                    workspace,
                    next: [],
                  },
                },
              }),
            ),
          ),
        );
        expect(removed).toMatchObject(protocol);
        const retry = yield* Effect.flip(
          client.mutate({ method: "create", requestId }, (intent) =>
            Effect.fail(
              new WorkspaceNotStartedError({
                reason: "start-failed",
                message: "start failed",
                remediation: "check status",
                context: { receipt: settled(intent, { ...foreign, state: "stopped" }) },
              }),
            ),
          ),
        );
        expect(retry).toMatchObject(protocol);
        expect(yield* client.list).toEqual([row]);
      }),
    ),
  );
}

test(
  "the project identity survives forgetting the last workspace and machine",
  onDisk(({ open }) =>
    Effect.gen(function* () {
      const first = yield* open();
      yield* first.bind(builder);
      yield* first.mutate({ ...create, machine: builder.alias }, succeed);
      const { scope } = yield* first.lookup(create.name);
      yield* first.unbind(builder.alias, true);
      const second = yield* open("alias");
      yield* second.mutate(create, succeed);
      expect((yield* second.lookup(create.name)).scope).toEqual({
        installationId: scope.installationId,
        projectId: scope.projectId,
      });
    }),
  ),
);

test(
  "the private ledger omits transient links, diagnostics, host paths and task data",
  onDisk(({ open, path }) =>
    Effect.gen(function* () {
      const client = yield* open();
      const canary = "do-not-store-443";
      const input = { ...create, taskInput: canary };
      yield* client.mutate(input, (intent) =>
        Effect.succeed({
          ...settled(intent, {
            routes: [`https://preview.example/${canary}`],
            directory: `/private/${canary}`,
          }),
          warnings: [canary],
          completed: [canary],
          output: canary,
        }),
      );
      const bytes = yield* Effect.promise(() => readFile(path, "utf8"));
      expect(bytes).not.toContain(canary);
      if (process.platform !== "win32")
        expect((yield* Effect.promise(() => stat(path))).mode & 0o777).toBe(0o600);
    }),
  ),
);

test(
  "a malformed payload or newer envelope fails closed without replacing the ledger",
  onDisk(({ open, path }) =>
    Effect.gen(function* () {
      const client = yield* open();
      const receipt = yield* client.mutate(create, succeed);
      const bytes = yield* Effect.promise(() => readFile(path, "utf8"));
      for (const [reason, data] of [
        ["decode", bytes.replaceAll(create.commit, "f".repeat(40))],
        ["decode", bytes.replace(/"intent":\s*\{/u, '$&"unexpected":true,')],
        ["newer-version", JSON.stringify({ version: 2, data: { projects: [] } })],
      ] as const) {
        expect(data).not.toBe(bytes);
        yield* Effect.promise(() => writeFile(path, data));
        expect(
          yield* Effect.flip(client.mutate({ method: "create", requestId: receipt.requestId }, unexpected)),
        ).toMatchObject({ _tag: "StateStoreError", reason });
        expect(yield* Effect.promise(() => readFile(path, "utf8"))).toBe(data);
      }
    }),
  ),
);
