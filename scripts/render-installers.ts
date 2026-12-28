import { chmod } from "node:fs/promises";
import { join } from "node:path";

interface InstallerDistribution {
  readonly version: string;
  readonly distDir: string;
  readonly baseUrl: string;
  readonly outputDir: string;
}

const platforms = [
  "linux-x64",
  "linux-arm64",
  "darwin-x64",
  "darwin-arm64",
  "windows-x64",
  "windows-arm64",
] as const;

class InstallerBuildError extends Error {}

export const renderInstallers = async ({ version, distDir, baseUrl, outputDir }: InstallerDistribution) => {
  if (!/^(?:v)?\d+\.\d+\.\d+(?:-[\w.-]+)?(?:\+[\w.-]+)?$/u.test(version)) {
    throw new InstallerBuildError(`Invalid release version: ${version}`);
  }
  const url = URL.parse(baseUrl);
  if (!url || !["http:", "https:", "file:"].includes(url.protocol) || url.search || url.hash) {
    throw new InstallerBuildError(`Expected a release artifact directory URL, got ${baseUrl}`);
  }
  const values = new Map([
    ["LANDO_VERSION", version],
    ["LANDO_BASE_URL", url.href.replaceAll("'", "%27")],
  ]);
  for (const platform of platforms) {
    const filename = `lando-${platform}${platform.startsWith("windows-") ? ".exe" : ""}`;
    const file = Bun.file(join(distDir, filename));
    if (!(await file.exists())) throw new InstallerBuildError(`Missing installer artifact: ${file.name}`);
    const hash = new Bun.CryptoHasher("sha256");
    for await (const chunk of file.stream()) hash.update(chunk);
    values.set(`LANDO_SHA_${platform.toUpperCase().replace("-", "_")}`, hash.digest("hex"));
  }

  const render = async (name: "install.sh" | "install.ps1") => {
    const template = await Bun.file(join(import.meta.dirname, name)).text();
    const rendered = template.replaceAll(
      /@@([A-Z0-9_]+)@@/gu,
      (placeholder, key: string) => values.get(key) ?? placeholder,
    );
    const leftover = rendered.match(/@@[A-Z0-9_]+@@/u);
    if (leftover) throw new InstallerBuildError(`Unfilled installer placeholder in ${name}: ${leftover[0]}`);
    return rendered;
  };
  const sh = await render("install.sh");
  const ps1 = await render("install.ps1");
  const shell = Bun.which("sh");
  if (shell) {
    const check = Bun.spawnSync([shell, "-n"], { stdin: Buffer.from(sh) });
    if (check.exitCode !== 0) throw new InstallerBuildError(check.stderr.toString());
  }
  const shellcheck = Bun.which("shellcheck");
  if (shellcheck) {
    const lint = Bun.spawnSync([shellcheck, "-s", "sh", "-"], { stdin: Buffer.from(sh) });
    if (lint.exitCode !== 0) throw new InstallerBuildError(lint.stdout.toString() + lint.stderr.toString());
  }

  const shPath = join(outputDir, "install.sh");
  await Bun.write(shPath, sh);
  await chmod(shPath, 0o755);
  await Bun.write(join(outputDir, "install.ps1"), ps1);
};

if (import.meta.main) {
  const [version, distDir, baseUrl, outputDir, ...extra] = Bun.argv.slice(2);
  if (!version || !distDir || !baseUrl || !outputDir || extra.length) {
    console.error(
      "Usage: bun scripts/render-installers.ts <version> <dist-dir> <artifact-base-url> <output-dir>",
    );
    process.exitCode = 1;
  } else {
    await renderInstallers({ version, distDir, baseUrl, outputDir });
  }
}
