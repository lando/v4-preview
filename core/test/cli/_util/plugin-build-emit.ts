import { readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";

export const bundleOutput = (cmd: readonly string[], cwd: string) => {
  const flag = cmd.indexOf("--outdir");
  const path = cmd[flag + 1];
  if (flag === -1 || path === undefined) throw new Error("Expected the bundle output directory");
  return resolve(cwd, path);
};

export const declarationOutput = async (cmd: readonly string[], cwd: string) => {
  const config = cmd.at(-1);
  if (config === undefined) throw new Error("Expected the declaration configuration");
  const { compilerOptions } = JSON.parse(await readFile(join(cwd, config), "utf8")) as {
    compilerOptions: { outDir: string };
  };
  return resolve(cwd, compilerOptions.outDir);
};

export const emitPluginBuildOutput = async (
  { cmd, cwd }: { readonly cmd: readonly string[]; readonly cwd: string },
  value = "true",
) => {
  if (cmd.includes("build")) {
    await writeFile(join(bundleOutput(cmd, cwd), "index.js"), `export const ok = ${value};\n`);
  }
  if (cmd.includes("tsc")) {
    await writeFile(
      join(await declarationOutput(cmd, cwd), "index.d.ts"),
      `export declare const ok = ${value};\n`,
    );
  }
  return { exitCode: 0 };
};
