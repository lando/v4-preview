import { darwinSetExtendedAttribute } from "../runtime/libc.ts";

/** Binary plist of the string `com.apple.backupd`, the value `tmutil addexclusion` writes. */
const EXCLUDED_BY_BACKUPD = Buffer.from(
  "62706c69737430305f1011636f6d2e6170706c652e6261636b75706408000000000000010100000000000000010000000000000000000000000000001c",
  "hex",
);

/**
 * Keep a directory and everything in it out of Time Machine. The mark follows the directory when it
 * is renamed. Best-effort: false when it was not set.
 */
export const excludeFromTimeMachine = (directory: string): boolean =>
  darwinSetExtendedAttribute(
    directory,
    "com.apple.metadata:com_apple_backup_excludeItem",
    EXCLUDED_BY_BACKUPD,
  );
