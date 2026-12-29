import { basename, win32 } from "node:path";

export const landoExecutableName = (platform: string): string =>
  platform === "win32" ? "lando.exe" : "lando";

export const isLandoExecutableName = (path: string, platform: string): boolean =>
  platform === "win32"
    ? win32.basename(path).toLowerCase() === landoExecutableName(platform)
    : basename(path) === landoExecutableName(platform);

export const canRepresentOnPath = (directory: string, platform: string): boolean =>
  !/[\r\n]/u.test(directory) && !directory.includes(platform === "win32" ? ";" : ":");

export class PathEnvironmentError extends Error {
  readonly _tag = "PathEnvironmentError";
  readonly remediation = "Choose a Lando install directory without a PATH separator or line break.";

  constructor(readonly directory: string) {
    super(`The Lando directory ${JSON.stringify(directory)} cannot be placed on PATH.`);
    this.name = this._tag;
  }
}
