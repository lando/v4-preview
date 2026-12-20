import { lstat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { AbsolutePath } from "@lando/sdk/schema";
import { Effect, Schema } from "effect";
import { TemplateRunStateError } from "./journal-state.ts";
import type { ManagedExportWriter } from "./managed-export.ts";

const bridge = "/usr/libexec/lando/checkpoint-export";
const policy = "/etc/lando/checkpoint-export.json";
const output = "/run/lando-checkpoint/managed/exports";

const Reply = Schema.Struct({
  kind: Schema.Literals(["ready", "refused", "occupied", "unconfirmed", "published"]),
  location: AbsolutePath,
  runId: Schema.String,
  revision: Schema.Int,
  tree: Schema.String,
  device: Schema.String,
  inode: Schema.String,
  outputDevice: Schema.optionalKey(Schema.String),
  outputInode: Schema.optionalKey(Schema.String),
  outputChange: Schema.optionalKey(Schema.String),
});
const decodeReply = Schema.decodeUnknownSync(Reply);

const trustedFile = async (path: string, executable: boolean) => {
  const file = await lstat(path);
  if (
    !file.isFile() ||
    file.uid !== 0 ||
    (file.mode & 0o6022) !== 0 ||
    (executable && (file.mode & 0o111) === 0)
  )
    return false;
  let ancestor = dirname(path);
  while (true) {
    const info = await lstat(ancestor);
    if (!info.isDirectory() || info.uid !== 0 || (info.mode & 0o022) !== 0) return false;
    const parent = dirname(ancestor);
    if (parent === ancestor) return true;
    ancestor = parent;
  }
};

const readReplies = (stream: ReadableStream<Uint8Array>) => {
  const reader = stream.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let pending = "";
  return async () => {
    while (!pending.includes("\n")) {
      const { value, done } = await reader.read();
      if (done || pending.length + value.byteLength > 4096)
        throw new Error("Invalid native export response.");
      pending += decoder.decode(value, { stream: true });
    }
    const newline = pending.indexOf("\n");
    const reply = decodeReply(JSON.parse(pending.slice(0, newline)));
    pending = pending.slice(newline + 1);
    return reply;
  };
};

const nativeWriter: ManagedExportWriter = {
  admit: (request) =>
    Effect.tryPromise({
      try: async () => {
        const { folder, runId, revision, tree } = request;
        const location = AbsolutePath.make(join(output, folder));
        const helper = Bun.spawn([bridge, "checkpoint-export-client"], {
          stdin: "pipe",
          stdout: "pipe",
          stderr: "ignore",
          env: {},
        });
        const close = async () => {
          helper.kill();
          await helper.exited;
        };
        const read = readReplies(helper.stdout);
        const check = async () => {
          const reply = await read();
          if (
            reply.location !== location ||
            reply.runId !== runId ||
            reply.revision !== revision ||
            reply.tree !== tree
          )
            throw new Error("The native receipt belongs to another export.");
          return reply;
        };
        try {
          helper.stdin.write(`${JSON.stringify({ folder, runId, revision, tree })}\n`);
          await helper.stdin.flush();
          const initial = await check();
          if (initial.kind !== "ready") {
            await helper.stdin.end();
            if ((await helper.exited) !== 0) throw new Error("Native export admission failed.");
            return {
              location,
              outcome: { ...initial, kind: initial.kind },
              publish: () => Effect.succeed({ kind: "unconfirmed" as const }),
            };
          }
          return {
            location,
            release: Effect.promise(close),
            publish: (entries) =>
              Effect.tryPromise({
                try: async () => {
                  if (entries.length > 128) throw new Error("Export entry limit exceeded.");
                  const payload = entries.map((entry) =>
                    entry.kind === "file"
                      ? { ...entry, bytes: Buffer.from(entry.bytes).toString("base64") }
                      : entry,
                  );
                  const line = JSON.stringify(payload);
                  if (Buffer.byteLength(line) > 12 * 1024 * 1024)
                    throw new Error("Export payload limit exceeded.");
                  helper.stdin.write(`${line}\n`);
                  await helper.stdin.end();
                  const receipt = await check();
                  if ((await helper.exited) !== 0 || receipt.kind === "ready")
                    return { kind: "unconfirmed" as const };
                  return { ...receipt, kind: receipt.kind };
                },
                catch: () => ({ kind: "unconfirmed" as const }),
              }).pipe(Effect.catch((outcome) => Effect.succeed(outcome))),
          };
        } catch (error) {
          await close();
          throw error;
        }
      },
      catch: () =>
        new TemplateRunStateError({
          destination: request.source,
          message: "The managed checkpoint writer could not verify its peer or storage.",
          remediation: "Preserve the checkpoint and check the pre-provisioned writer.",
        }),
    }),
};

export const linuxManagedExportWriter = Effect.fnUntraced(function* () {
  if (process.platform !== "linux" || process.getuid?.() === 0) return undefined;
  const trusted = yield* Effect.promise(async () =>
    (
      await Promise.all([trustedFile(bridge, true), trustedFile(policy, false)]).catch(() => [false, false])
    ).every(Boolean),
  );
  return trusted ? nativeWriter : undefined;
});
