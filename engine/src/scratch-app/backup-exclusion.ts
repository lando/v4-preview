/**
 * Time Machine exclusion for scratch instance directories on macOS.
 *
 * Scratch instances live under the user data root, which Time Machine backs
 * up, so a detached scratch copy would land in every backup until destroyed.
 * Setting the sticky `com.apple.metadata:com_apple_backup_excludeItem`
 * extended attribute on the instance directory at acquisition excludes the
 * whole subtree, needs no subprocess and no admin rights, and dies with the
 * directory at destroy. It is best-effort: any failure leaves acquisition
 * untouched.
 */

export const TIME_MACHINE_EXCLUDE_XATTR = "com.apple.metadata:com_apple_backup_excludeItem" as const;

/**
 * Binary-plist encoding of the string `com.apple.backupd`, the value backupd
 * recognizes for the sticky exclusion attribute (a boolean true parses but
 * does not exclude).
 */
export const TIME_MACHINE_EXCLUDE_VALUE: Uint8Array = Uint8Array.from([
  0x62, 0x70, 0x6c, 0x69, 0x73, 0x74, 0x30, 0x30, 0x5f, 0x10, 0x11, 0x63, 0x6f, 0x6d, 0x2e, 0x61, 0x70, 0x70,
  0x6c, 0x65, 0x2e, 0x62, 0x61, 0x63, 0x6b, 0x75, 0x70, 0x64, 0x08, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x01,
  0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
  0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x1c,
]);

export type SetExtendedAttribute = (path: string, name: string, value: Uint8Array) => boolean;

export interface BackupExclusionDeps {
  readonly platform: string;
  readonly setXattr: SetExtendedAttribute;
}

let darwinSetXattr: SetExtendedAttribute | undefined;
let darwinSetXattrLoaded = false;
let _darwinLibrary: unknown;

const loadDarwinSetXattr = (): SetExtendedAttribute | undefined => {
  if (darwinSetXattrLoaded) return darwinSetXattr;
  darwinSetXattrLoaded = true;
  try {
    const ffi: typeof import("bun:ffi") = require("bun:ffi");
    // Keep the library object referenced: dropping it may dlclose libSystem
    // and leave the symbol stale for a later call.
    const library = ffi.dlopen("/usr/lib/libSystem.B.dylib", {
      setxattr: { args: ["ptr", "ptr", "ptr", "u64", "u32", "i32"], returns: "i32" },
    });
    _darwinLibrary = library;
    const { symbols } = library;
    darwinSetXattr = (path, name, value) => {
      const pathBytes = Buffer.from(`${path}\0`, "utf8");
      const nameBytes = Buffer.from(`${name}\0`, "utf8");
      const valueBytes = Buffer.from(value);
      return (
        symbols.setxattr(
          ffi.ptr(pathBytes),
          ffi.ptr(nameBytes),
          ffi.ptr(valueBytes),
          BigInt(valueBytes.length),
          0,
          0,
        ) === 0
      );
    };
  } catch {
    // No usable libc binding: exclusion stays best-effort and acquisition proceeds.
  }
  return darwinSetXattr;
};

const defaultDeps = (): BackupExclusionDeps => ({
  platform: process.platform,
  setXattr: (path, name, value) => loadDarwinSetXattr()?.(path, name, value) ?? false,
});

/**
 * Mark one scratch instance directory excluded from Time Machine. Returns
 * whether the attribute was set; never throws, so acquisition cannot fail
 * because exclusion could not be applied.
 */
export const excludeScratchFromBackup = (
  instanceRoot: string,
  deps: BackupExclusionDeps = defaultDeps(),
): boolean => {
  if (deps.platform !== "darwin") return false;
  try {
    return deps.setXattr(instanceRoot, TIME_MACHINE_EXCLUDE_XATTR, TIME_MACHINE_EXCLUDE_VALUE);
  } catch {
    return false;
  }
};
