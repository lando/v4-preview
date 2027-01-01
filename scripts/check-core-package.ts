#!/usr/bin/env bun
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join, relative, resolve, sep } from "node:path";
import { CONTAINER_HELPER_ARCHES, CONTAINER_HELPER_FILE } from "@lando/container-runtime/container-helper";
import { containerHelperNotices } from "@lando/container-runtime/container-helper/notices";
import { isContainerHelperBuildInput } from "@lando/container-runtime/container-helper/source";

const notices = "dist/THIRD_PARTY_NOTICES.md";
const schemas = ["dist/schemas", "dist/command-schemas"];

// Check npm's actual tarball. The release stage has already generated the prepack notices.
export const packCorePackage = async (core: string) => {
  const destination = await mkdtemp(join(tmpdir(), "lando-core-pack-"));
  try {
    const npm = process.platform === "win32" ? "npm.cmd" : "npm";
    const cache = join(destination, "cache");
    await Bun.$`${npm} pack --offline --ignore-scripts --cache ${cache} --pack-destination ${destination}`
      .cwd(core)
      .quiet();
    const archive = (await readdir(destination)).find((name) => name.endsWith(".tgz"));
    if (!archive) throw new Error("npm pack did not produce a core archive.");
    return await new Bun.Archive(Bun.file(join(destination, archive))).files();
  } finally {
    await rm(destination, { recursive: true, force: true });
  }
};

const packageFiles = async (root: string, dir: string, pattern: RegExp): Promise<string[]> => {
  const paths = [];
  for (const entry of await readdir(join(root, dir), { recursive: true, withFileTypes: true })) {
    if (entry.isFile() && pattern.test(entry.name)) {
      paths.push(relative(root, join(entry.parentPath, entry.name)).replaceAll(sep, "/"));
    }
  }
  return paths;
};

export const assertCorePackage = async (core: string, files: ReadonlyMap<string, Blob>): Promise<void> => {
  const distribution = new Set([notices]);
  for (const dir of schemas) {
    distribution.add(`${dir}/index.json`);
    for (const path of await packageFiles(resolve(core, ".."), dir, /\.json$/u)) distribution.add(path);
  }
  for (const name of files.keys()) {
    if (name.startsWith("package/dist/") && !distribution.has(name.slice("package/".length))) {
      throw new Error(`Unexpected @lando/core distribution file: ${name}`);
    }
  }
  const helper = join(core, "container-helper");
  const required = [
    "bin/lando.ts",
    "src/index.ts",
    ...distribution,
    "container-helper/dist/source-digest",
    "container-helper/dist/licenses/go/files.json",
    ...CONTAINER_HELPER_ARCHES.map((arch) => `container-helper/dist/linux-${arch}/${CONTAINER_HELPER_FILE}`),
    ...(await containerHelperNotices(join(helper, "dist"))).map(
      (path) => `container-helper/dist/licenses/go/${basename(path)}`,
    ),
    ...(await readdir(helper)).filter(isContainerHelperBuildInput).map((name) => `container-helper/${name}`),
  ];
  for (const dir of ["src", "bin"]) {
    required.push(...(await packageFiles(core, dir, /\.[cm]?[jt]s$/u)));
  }
  for (const path of required) {
    if (!files.get(`package/${path}`)?.size) {
      throw new Error(`Missing or empty @lando/core package file: ${path}`);
    }
  }
};

if (import.meta.main) {
  const core = resolve(import.meta.dirname, "../core");
  await assertCorePackage(core, await packCorePackage(core));
}
