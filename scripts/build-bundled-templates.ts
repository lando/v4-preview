import { lstat, mkdir, readFile, readdir } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { compileTemplateSource } from "@lando/scaffold/template";
import { isErrnoCode } from "@lando/sdk/errors";
import { Result } from "effect";
import { formatGeneratedPaths } from "./_codegen-output.ts";

const root = resolve(import.meta.dirname, "../templates");
const output = resolve(import.meta.dirname, "../scaffold/src/generated/bundled-templates.ts");
const list = async (path: string) =>
  (await readdir(path, { withFileTypes: true })).sort((a, b) =>
    a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
  );
const exists = (path: string) =>
  lstat(path).catch((error: unknown) => {
    if (isErrnoCode(error, "ENOENT")) return undefined;
    throw error;
  });

const assets = async (root: string, parent = ""): Promise<ReadonlyArray<readonly [string, string]>> => {
  const files: Array<readonly [string, string]> = [];
  for (const entry of await list(join(root, parent))) {
    const path = parent === "" ? entry.name : `${parent}/${entry.name}`;
    if (entry.isDirectory()) files.push(...(await assets(root, path)));
    else if (entry.isFile()) files.push([path, (await readFile(join(root, path))).toString("base64")]);
    else throw new Error(`Bundled template payload is not an ordinary file or directory: ${path}`);
  }
  return files;
};

const entries = [];
for (const dir of await list(root)) {
  if (!dir.isDirectory()) {
    if (dir.isSymbolicLink()) throw new Error(`Bundled template directory cannot be a link: ${dir.name}`);
    continue;
  }
  if (!/^[a-z0-9][a-z0-9-]*$/u.test(dir.name)) throw new Error(`Invalid bundled template id: ${dir.name}`);
  const directory = join(root, dir.name);
  const manifest = join(directory, "template.yml");
  if (!(await lstat(manifest)).isFile()) throw new Error(`Expected a bundled template manifest: ${manifest}`);
  const compiled = compileTemplateSource(
    await readFile(manifest, "utf8"),
    (await exists(join(directory, "files"))) !== undefined,
    "bundled",
  );
  if (Result.isFailure(compiled)) throw new Error(`${dir.name}: ${compiled.failure.message}`);
  const { valueBatches, ...source } = compiled.success;
  if (source.id !== dir.name)
    throw new Error(`Template id ${source.id} does not match directory ${dir.name}`);
  const directories = new Map<string, ReadonlyArray<readonly [string, string]>>();
  for (const step of source.steps) {
    if (!("files" in step) || directories.has(step.files.directory)) continue;
    const path = step.files.directory;
    const mergeOnly = source.steps.every(
      (candidate, i) =>
        !("files" in candidate) || candidate.files.directory !== path || source.assignments.includes(i),
    );
    let current = directory;
    for (const part of path.split("/")) {
      if (part.length === 0 || /[\\:\p{Cc}]|[. ]$/u.test(part))
        throw new Error(`Invalid bundled template directory: ${path}`);
      current = join(current, part);
      const state = await exists(current);
      if (state === undefined && path === "files" && mergeOnly) {
        directories.set(path, []);
        break;
      }
      if (!state?.isDirectory()) throw new Error(`Expected a bundled template directory: ${path}`);
    }
    if (!directories.has(path)) directories.set(path, await assets(current));
  }
  entries.push({
    source: { ...source, valueBatches: valueBatches.map((batch) => [...batch]) },
    directories: [...directories],
  });
}

await mkdir(dirname(output), { recursive: true });
await Bun.write(
  output,
  `/** **GENERATED FILE** — do not edit by hand. Regenerate with bun run scripts/build-bundled-templates.ts. */\nimport type { BundledTemplateEntry } from "../bundled-templates.ts";\nexport const BUNDLED_TEMPLATES: readonly BundledTemplateEntry[] = ${JSON.stringify(entries, null, 2)};\n`,
);
await formatGeneratedPaths([output]);
