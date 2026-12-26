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

export const serviceConfigMount = (
  catalog: { readonly id: string; readonly entry: CatalogEntry | undefined },
  key: string,
  service: Readonly<Record<string, unknown>>,
  source: unknown,
  hasOwnImage: boolean,
): { readonly target: string; readonly companion: boolean } | undefined => {
  // Lando 3 mounted a key that is itself a container path there.
  if (key.startsWith("/")) return { target: key, companion: false };
  if (catalog.id === "php") {
    const via = service.via;
    const nginx = via === "nginx" || (typeof via === "string" && via.startsWith("nginx:"));
    // `configFiles.php` needs Lando's own PHP image and a file inside the app; a plain mount needs neither.
    if (key === "php" && (hasOwnImage || isOutsideApp(source)))
      return { target: PHP_SETTINGS, companion: false };
    if (key === "pool") return { target: "/usr/local/etc/php-fpm.d/zz-lando.conf", companion: false };
    if (key === "vhosts") {
      return {
        target: nginx ? "/etc/nginx/conf.d/default.conf" : "/etc/apache2/sites-enabled/000-default.conf",
        companion: nginx,
      };
    }
    if (key === "server") {
      return { target: nginx ? "/etc/nginx/nginx.conf" : "/etc/apache2/apache2.conf", companion: nginx };
    }
    return undefined;
  }
  const target = catalog.entry?.configMounts?.[key];
  return target === undefined ? undefined : { target, companion: false };
};
