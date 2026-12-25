import { expect, test } from "bun:test";
import { appendFile, chmod, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type ManagedFile, PortablePath } from "@lando/sdk/schema";
import { Effect } from "effect";
import { composeBlock } from "../src/marker.ts";
import { makeDiskBackend, makeManagedFileService } from "../src/service.ts";
import { failure, ownerOnlyFileAccess, scoped } from "./batch-fixture.ts";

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

const withDiskApp = async (
  body: (app: { readonly target: string; readonly apply: ReturnType<typeof bindApply> }) => Promise<void>,
  beforeCommitCheck?: () => Promise<void> | void,
) => {
  const root = await mkdtemp(join(tmpdir(), "lando-dotenv-disk-"));
  try {
    const backend = Effect.runSync(
      makeDiskBackend({
        defaultBase: () => root,
        privateFileAccess: ownerOnlyFileAccess,
        ...(beforeCommitCheck === undefined ? {} : { beforeCommitCheck }),
      }),
    );
    const service = Effect.runSync(makeManagedFileService(backend, undefined, { defaultBase: root }));
    await body({
      target: join(root, ".env"),
      apply: bindApply(service),
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
};

const bindApply =
  (service: Effect.Success<ReturnType<typeof makeManagedFileService>>) => (perms?: ManagedFile["perms"]) =>
    service.apply([perms === undefined ? ENTRY : { ...ENTRY, perms }]);

test("an edit landing in the commit window is preserved by a recompute", async () => {
  let checks = 0;
  let target = "";
  await withDiskApp(
    async (app) => {
      target = app.target;
      await writeFile(target, "USER=1\n");
      await scoped(app.apply());
      expect(await readFile(target, "utf8")).toBe(`USER=1\nAPP_KEY=base64:generated\n\n${BLOCK}\n`);
    },
    async () => {
      checks += 1;
      if (checks !== 1) return;
      await appendFile(target, "APP_KEY=base64:generated\n");
    },
  );
});

test("a second edit in the retry window fails without overwriting the latest edit", async () => {
  let checks = 0;
  let target = "";
  await withDiskApp(
    async (app) => {
      target = app.target;
      await writeFile(target, "USER=0\n");
      const error = await failure(app.apply());
      expect(error.reason).toBe("conflict");
      expect(await readFile(target, "utf8")).toBe("USER=2\n");
    },
    async () => {
      checks += 1;
      await writeFile(target, `USER=${checks}\n`);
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
      const error = await failure(app.apply());
      expect(error.reason).toBe("decode");
      expect(await readFile(target)).toEqual(Buffer.from([0xff, 0xfe]));
    },
    async () => {
      checks += 1;
      if (checks !== 1) return;
      await writeFile(target, Buffer.from([0xff, 0xfe]));
    },
  );
});

test("preserves the BOM and existing private mode when updating .env", async () => {
  await withDiskApp(async ({ target, apply }) => {
    await writeFile(target, "\uFEFFUSER=1\n", { mode: 0o600 });
    await scoped(apply());
    expect(await readFile(target, "utf8")).toBe(`\uFEFFUSER=1\n\n${BLOCK}\n`);
    if (process.platform !== "win32") expect((await stat(target)).mode & 0o777).toBe(0o600);
  });
});

test.skipIf(process.platform === "win32")(
  "an update keeps shared write access unless the entry sets perms",
  async () => {
    await withDiskApp(async ({ target, apply }) => {
      await writeFile(target, "USER=1\n");
      await chmod(target, 0o664);
      await scoped(apply());
      expect((await stat(target)).mode & 0o777).toBe(0o664);
      await writeFile(target, "USER=2\n");
      await scoped(apply("0600"));
      expect((await stat(target)).mode & 0o777).toBe(0o600);
    });
  },
);
