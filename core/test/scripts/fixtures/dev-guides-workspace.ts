import { cp, mkdir, mkdtemp, rm, symlink, unlink } from "node:fs/promises";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import rootManifest from "../../../../package.json";

export interface DevGuidesWorkspace {
  readonly root: string;
  readonly dispose: () => Promise<void>;
}

/** A disposable source workspace, not a second guide-discovery mode. */
export const makeDevGuidesWorkspace = async (repository: string): Promise<DevGuidesWorkspace> => {
  const parent = resolve(repository, ".tmp");
  await mkdir(parent, { recursive: true });
  const root = await mkdtemp(join(parent, "dev-guides-workspace-"));
  const links: string[] = [];
  const dispose = async () => {
    // The package links point only at disposable copies, not the real checkout.
    // Unlink first so recursive removal does not traverse directory junctions.
    for (const link of links) {
      await unlink(link).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
      });
    }
    await rm(root, { recursive: true, force: true });
  };
  const copy = (path: string, workspace = false) => {
    const sourceRoot = resolve(repository, path);
    return cp(sourceRoot, resolve(root, path), {
      recursive: true,
      dereference: true,
      filter: (source) => {
        // The source guide pipeline consumes package sources, metadata and generated source
        // assets, not workspace test trees or built packages. Keep nested source directories
        // such as sdk/src/test, which is a public export.
        const topLevel = relative(sourceRoot, source).split(sep)[0];
        if (workspace && (topLevel === "test" || topLevel === "dist")) return false;
        return (
          !["node_modules", ".tmp", ".cache"].includes(basename(source)) && !source.endsWith(".tsbuildinfo")
        );
      },
    });
  };
  try {
    // The CLI and generator anchor discovery to their own script locations. Copy
    // the scripts and configuration so the real pipeline sees only fixture guides.
    for (const path of ["scripts", "package.json", "tsconfig.base.json", "bunfig.toml", ".bun-version"]) {
      await copy(path);
    }
    await mkdir(resolve(root, "docs/guides"), { recursive: true });
    await mkdir(resolve(root, "node_modules/.cache"), { recursive: true });
    for (const pattern of rootManifest.workspaces.packages) {
      for await (const manifest of new Bun.Glob(`${pattern}/package.json`).scan({ cwd: repository })) {
        const directory = dirname(manifest);
        if (directory === "docs") continue;
        await copy(directory, true);
        const { name }: { name: string } = await Bun.file(resolve(repository, manifest)).json();
        const link = resolve(root, "node_modules", name);
        await mkdir(dirname(link), { recursive: true });
        await symlink(resolve(root, directory), link, "junction");
        links.push(link);
      }
    }
    // Third-party imports resolve through the ancestor checkout. The pipeline's
    // explicit type-root path also needs a local entry.
    await cp(resolve(repository, "node_modules/@types"), resolve(root, "node_modules/@types"), {
      recursive: true,
      dereference: true,
    });
    return { root, dispose };
  } catch (error) {
    await dispose();
    throw error;
  }
};
