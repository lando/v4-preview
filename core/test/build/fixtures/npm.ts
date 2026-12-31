/**
 * The pack test shells out to whatever `npm` is first on PATH. A missing or
 * broken npm is a host prerequisite failure, not a Lando defect, so probe it
 * and skip rather than fail (CI images ship a working npm and still run it).
 */
export const npmIsUsable = (): boolean => {
  try {
    const npm = process.platform === "win32" ? "npm.cmd" : "npm";
    const probe = Bun.spawnSync([npm, "--version"], { stdout: "pipe", stderr: "pipe" });
    // --workspace needs npm 7+; older or broken npm is the host failure this skips.
    const major = Number.parseInt(probe.stdout.toString().trim().split(".")[0] ?? "", 10);
    return probe.exitCode === 0 && major >= 7;
  } catch {
    return false;
  }
};
