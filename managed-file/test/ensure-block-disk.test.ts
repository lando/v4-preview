import { expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ManagedFileError } from "@lando/sdk/errors";
import { type ManagedFile, PortablePath } from "@lando/sdk/schema";
import { Cause, Effect } from "effect";
import { composeBlock } from "../src/marker.ts";
import { makeDiskBackend, makeManagedFileService } from "../src/service.ts";

const NOTICE = "Lando rewrites this block from the app's Landofile on every start.";
const BLOCK = composeBlock("#", "dotenv", `# ${NOTICE}\nDB_HOST=database\n`);
const ENTRY: ManagedFile = {
  id: "lando:dotenv:.env",
  owner: "lando:dotenv",
  path: PortablePath.make(".env"),
  mode: "block",
  format: "env",
  marker: "dotenv",
  content: { kind: "structured", data: { DB_HOST: "database" } },
  onConflict: "overwrite",
  ensureBlock: { notice: NOTICE },
};
const privateFileAccess = { enforce: async () => {}, verify: async () => {} };

const withDiskApp = async (
  body: (app: {
    readonly root: string;
    readonly target: string;
    readonly apply: () => Promise<unknown>;
  }) => Promise<void>,
  beforeCommitCheck?: () => Promise<void> | void,
) => {
  const root = await mkdtemp(join(tmpdir(), "lando-dotenv-disk-"));
  try {
    const backend = Effect.runSync(
      makeDiskBackend({
        defaultBase: () => root,
        ledgerRoot: () => join(root, "ledger"),
        privateFileAccess,
        ...(beforeCommitCheck === undefined ? {} : { beforeCommitCheck }),
      }),
    );
    const service = Effect.runSync(
      makeManagedFileService(backend, undefined, { defaultBase: root, ledgerBase: root }),
    );
    await body({
      root,
      target: join(root, ".env"),
      apply: () => Effect.runPromise(Effect.scoped(service.apply([ENTRY]))),
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
};

const failure = async (run: () => Promise<unknown>): Promise<ManagedFileError> => {
  try {
    await run();
  } catch (cause) {
    const error = cause instanceof ManagedFileError ? cause : Cause.squash(cause as Cause.Cause<unknown>);
    if (error instanceof ManagedFileError) return error;
    throw error;
  }
  throw new Error("expected a ManagedFileError failure");
};

test("an edit landing in the commit window is preserved by a recompute", async () => {
  let checks = 0;
  let target = "";
  await withDiskApp(
    async (app) => {
      target = app.target;
      await writeFile(target, "USER=1\n");
      await app.apply();
      expect(await readFile(target, "utf8")).toBe(`USER=1\nAPP_KEY=base64:generated\n\n${BLOCK}\n`);
    },
    async () => {
      checks += 1;
      if (checks !== 1) return;
      const { appendFile } = await import("node:fs/promises");
      await appendFile(target, "APP_KEY=base64:generated\n");
    },
  );
});

test("a second edit in the retry window fails a conflict with retry advice", async () => {
  let checks = 0;
  let target = "";
  await withDiskApp(
    async (app) => {
      target = app.target;
      await writeFile(target, "USER=0\n");
      const error = await failure(app.apply);
      expect(error.reason).toBe("conflict");
      expect(error.remediation).toContain("changed while Lando was updating it");
    },
    async () => {
      checks += 1;
      const { writeFile: write } = await import("node:fs/promises");
      await write(target, `USER=${checks}\n`);
    },
  );
});

test("invalid UTF-8 appearing in the commit window fails as decode", async () => {
  let checks = 0;
  let target = "";
  await withDiskApp(
    async (app) => {
      target = app.target;
      await writeFile(target, "USER=1\n");
      const error = await failure(app.apply);
      expect(error.reason).toBe("decode");
    },
    async () => {
      checks += 1;
      if (checks !== 1) return;
      await writeFile(target, Buffer.from([0xff, 0xfe]));
    },
  );
});
