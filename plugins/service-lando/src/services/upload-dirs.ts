import { posix } from "node:path";
import { type ServiceConfig, isUploadDir } from "@lando/sdk/schema";
import { ServiceConfigIssue, type ServiceConfigWarning } from "./_feature-helpers.ts";
import { appMountTarget } from "./_volume-helpers.ts";

/**
 * Translate one validated `uploadDirs` path into a server regex body. Dots are
 * literal; `*` is one run of non-slash characters, including none. `**` is
 * rejected by the schema.
 */
export const uploadDirRegex = (path: string, index = 0): string => {
  if (!isUploadDir(path)) {
    throw new ServiceConfigIssue(
      ["uploadDirs", index],
      "uploadDirs path is not a safe webroot-relative directory.",
      "Use a webroot-relative path with only letters, digits, '.', '_', '/', '-' and single-segment '*'.",
    );
  }
  return path.replaceAll(".", "\\.").replaceAll("*", "[^/]*");
};

/**
 * Warn about `uploadDirs` entries that spell out the webroot they are already
 * relative to. A nested directory of the same name is legal, so this is advice.
 */
export const uploadDirWarnings = (
  { uploadDirs = [], appMount }: Pick<ServiceConfig, "uploadDirs" | "appMount">,
  resolvedWebroot: string,
): ReadonlyArray<ServiceConfigWarning> => {
  if (appMount === false) return [];
  const webroot = posix.relative(appMountTarget(appMount), resolvedWebroot);
  if (webroot === "" || webroot === ".." || webroot.startsWith("../")) return [];
  return uploadDirs.flatMap((entry, index) => {
    if (entry !== webroot && !entry.startsWith(`${webroot}/`)) return [];
    const intended = entry.slice(webroot.length + 1);
    return [
      {
        reason: "upload-dirs.repeats-webroot",
        path: ["uploadDirs", index],
        message: `uploadDirs entries are relative to the webroot, so ${entry} protects ${posix.join(resolvedWebroot, entry)}, not ${posix.join(resolvedWebroot, intended)}.`,
        suggestion: isUploadDir(intended)
          ? `Write ${intended} instead. Keep ${entry} only if the webroot really contains a ${webroot} directory.`
          : `List each upload directory by its path inside the webroot, such as uploads. Keep ${entry} only if the webroot really contains a ${webroot} directory.`,
      },
    ];
  });
};
