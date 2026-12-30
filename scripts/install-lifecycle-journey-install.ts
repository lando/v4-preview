import { copyFile, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { CI_PLATFORMS, releaseBinaryFileName } from "./ci-platforms.ts";
import { LifecycleJourneyError } from "./install-lifecycle-journey-runner.ts";
import { renderInstallers } from "./render-installers.ts";

export const prepareLifecycleDistribution = async (binary: string, workDir: string, version: string) => {
  const windows = process.platform === "win32";
  const platform = `${windows ? "windows" : process.platform}-${process.arch}`;
  const host = CI_PLATFORMS.find(({ id }) => id === platform);
  if (host === undefined) throw new LifecycleJourneyError(`No installer artifact for ${platform}.`);
  const releaseDir = join(workDir, "distribution-fixture");
  await mkdir(releaseDir);
  const payload = join(releaseDir, releaseBinaryFileName(host));
  await Promise.all(
    CI_PLATFORMS.map((target) => {
      const path = join(releaseDir, releaseBinaryFileName(target));
      return target === host ? copyFile(binary, path) : writeFile(path, "Unused platform fixture\n");
    }),
  );
  await renderInstallers({
    version,
    distDir: releaseDir,
    baseUrl: pathToFileURL(releaseDir).href,
    outputDir: releaseDir,
  });
  const hash = new Bun.CryptoHasher("sha256");
  for await (const chunk of Bun.file(binary).stream()) hash.update(chunk);
  return {
    payload,
    sha256: hash.digest("hex"),
    argv: windows
      ? [
          Bun.which("pwsh") ?? "powershell.exe",
          "-NoProfile",
          "-NonInteractive",
          "-ExecutionPolicy",
          "Bypass",
          "-File",
          join(releaseDir, "install.ps1"),
        ]
      : ["sh", join(releaseDir, "install.sh")],
    env: { LANDO_INSTALL_NONINTERACTIVE: "1", LANDO_INSTALL_SKIP_SETUP: "1" },
  };
};
