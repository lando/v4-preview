import { copyFile, mkdir, readFile, stat } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import * as Schema from "effect/Schema";

export const scaffoldSchema = Schema.Struct({
  ok: Schema.Literal(true),
  result: Schema.Struct({
    status: Schema.Literal("created"),
    destination: Schema.String,
    template: Schema.Struct({ id: Schema.Literal("plugin") }),
    files: Schema.Array(Schema.Struct({ path: Schema.String })),
  }),
});
export const testSchema = Schema.Struct({
  ok: Schema.Literal(true),
  result: Schema.Struct({ pluginName: Schema.String, exitCode: Schema.Number }),
});
export const buildSchema = Schema.Struct({
  ok: Schema.Literal(true),
  result: Schema.Struct({
    entrypoints: Schema.Array(Schema.String),
    outputs: Schema.Array(Schema.String),
    exitCode: Schema.Number,
  }),
});
export const publishSchema = Schema.Struct({
  ok: Schema.Literal(true),
  result: Schema.Struct({
    dryRun: Schema.Boolean,
    published: Schema.Boolean,
    rebuilt: Schema.Boolean,
    tested: Schema.Boolean,
    packageContents: Schema.Array(Schema.String),
    exitCode: Schema.Number,
  }),
});

const asRecord = (value: unknown): Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? Object.fromEntries(Object.entries(value))
    : {};

export const readJson = async (path: string): Promise<Record<string, unknown>> => {
  const parsed: unknown = JSON.parse(await readFile(path, "utf8"));
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))
    throw new Error(`${path} does not contain a JSON object`);
  return asRecord(parsed);
};

export const objectField = (value: unknown, key: string): Record<string, unknown> =>
  asRecord(asRecord(value)[key]);

export const stringField = (value: unknown, key: string): string | undefined => {
  const field = asRecord(value)[key];
  return typeof field === "string" ? field : undefined;
};

export const installedVersion = async (root: string, name: string): Promise<string | undefined> =>
  readJson(join(root, "node_modules", name, "package.json")).then(
    (pkg) => stringField(pkg, "version"),
    (cause: unknown) => {
      if (cause instanceof Error && "code" in cause && cause.code === "ENOENT") return undefined;
      throw cause;
    },
  );

export const readAuthoredFiles = async (project: string, files: readonly string[]) =>
  Object.fromEntries(
    await Promise.all(
      files.map(async (path) => [path, (await readFile(join(project, path))).toString("base64")] as const),
    ),
  );

// A clone carries the project files a user commits, without generated or installed trees.
export const copyAuthoredProject = async (source: string, target: string, files: readonly string[]) => {
  await mkdir(target, { recursive: true });
  for (const entry of files) {
    const from = join(source, entry);
    const to = join(target, entry);
    await mkdir(dirname(to), { recursive: true });
    await copyFile(from, to);
  }
};

export const pinnedSdkArchive = async (project: string): Promise<string> => {
  const spec = objectField(await readJson(join(project, "package.json")), "devDependencies")["@lando/sdk"];
  if (typeof spec !== "string" || !spec.startsWith("file:"))
    throw new Error("devDependencies['@lando/sdk'] is not a file: reference");
  const path = resolve(project, spec.slice("file:".length));
  const entry = await stat(path).catch(() => undefined);
  if (entry?.isFile() !== true) throw new Error(`${path} is not the pinned SDK archive`);
  return path;
};

export const vendoredSdkVersion = async (path: string): Promise<string | undefined> => {
  const entries = await new Bun.Archive(new Uint8Array(await readFile(path))).files("package/package.json");
  const manifest = entries.get("package/package.json");
  if (manifest === undefined) throw new Error("The vendored SDK archive has no package manifest");
  return stringField(await manifest.json(), "version");
};
