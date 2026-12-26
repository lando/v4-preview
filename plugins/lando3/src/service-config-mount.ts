import { posix, win32 } from "node:path";
import type { CatalogEntry } from "./catalog.ts";
import { hasPlainObjectPrototype } from "./lowering-contract.ts";

/** `legacy` is the Lando 3 service; `converted` is what a file already in Lando 4 form gives it. */
export const replacesImage = (
  legacy: unknown,
  converted: Readonly<Record<string, unknown>> = {},
): boolean => {
  const overrides =
    hasPlainObjectPrototype(legacy) && hasPlainObjectPrototype(legacy.overrides) ? legacy.overrides : {};
  const { image, build } = converted;
  return (
    overrides.image !== undefined ||
    overrides.build !== undefined ||
    image !== undefined ||
    (hasPlainObjectPrototype(build) && build.context !== undefined)
  );
};

const isOutsideApp = (source: unknown): boolean =>
  typeof source === "string" &&
  (source.startsWith("~") ||
    win32.isAbsolute(source) ||
    /^\.\.(?:\/|$)/u.test(posix.normalize(source.replaceAll("\\", "/"))));

const PHP_SETTINGS = "/usr/local/etc/php/conf.d/zzz-lando-my-custom.ini";

/** An app's own PHP settings file where Lando 3 mounted it. */
export const phpSettingsMount = (source: string) => ({
  type: "bind",
  source,
  target: PHP_SETTINGS,
  readOnly: true,
});

/** Where a file from `config` goes, when no `configFiles` slot takes it. */
export const serviceConfigTarget = (
  catalog: { readonly id: string; readonly entry: CatalogEntry | undefined },
  key: string,
  source: unknown,
  hasOwnImage: boolean,
): string | undefined => {
  // Lando 3 mounted a key that is itself a container path there.
  if (key.startsWith("/")) return key;
  if (catalog.id === "php") {
    // `configFiles.php` needs Lando's own PHP image and a file inside the app; a plain mount needs neither.
    if (key === "php" && (hasOwnImage || isOutsideApp(source))) return PHP_SETTINGS;
    return key === "pool" ? "/usr/local/etc/php-fpm.d/zz-lando.conf" : undefined;
  }
  return catalog.entry?.configMounts?.[key];
};
