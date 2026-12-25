import type { ServiceBuildAcquisition } from "@lando/sdk/services";
import type { PhpExtensionName } from "./php-extension-catalog.ts";

export interface PhpPinnedFile {
  readonly tool: "composer" | "wp-cli" | "xdebug" | PhpExtensionName;
  readonly version: string;
  readonly url: string;
  readonly sha256: string;
  readonly path: string;
  readonly executable: boolean;
}

/**
 * A pinned download acquired on the host. Context names accept only lowercase letters, digits,
 * `.`, `_`, and `-`, while upstream versions keep their own spelling (`3.5.0RC1`, `2.9.0-RC1`).
 */
export const phpPinnedFileAcquisition = (
  file: PhpPinnedFile,
): Extract<ServiceBuildAcquisition, { readonly kind: "file" }> => ({
  kind: "file",
  url: file.url,
  sha256: file.sha256,
  contextName: `php-${file.tool}-${file.version.toLowerCase().replace(/[^a-z0-9._-]/gu, "-")}`,
  path: file.path,
  executable: file.executable,
});
