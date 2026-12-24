import { posix, win32 } from "node:path";
import type { CatalogEntry } from "./catalog.ts";
import { hasPlainObjectPrototype } from "./lowering-contract.ts";

/** `configFiles.php` needs Lando's own PHP image and a file inside the app; a plain mount needs neither. */
const needsPhpIniMount = (service: Readonly<Record<string, unknown>>, source: unknown): boolean => {
  const { image, build } = hasPlainObjectPrototype(service.overrides) ? service.overrides : {};
  return (
    image !== undefined ||
    build !== undefined ||
    (typeof source === "string" &&
      (source.startsWith("~") ||
        win32.isAbsolute(source) ||
        /^\.\.(?:\/|$)/u.test(posix.normalize(source.replaceAll("\\", "/")))))
  );
};

export const serviceConfigMount = (
  catalog: { readonly id: string; readonly entry: CatalogEntry | undefined },
  key: string,
  service: Readonly<Record<string, unknown>>,
  source: unknown,
): { readonly target: string; readonly companion: boolean } | undefined => {
  if (catalog.id === "php") {
    const via = service.via;
    const nginx = via === "nginx" || (typeof via === "string" && via.startsWith("nginx:"));
    if (key === "php" && needsPhpIniMount(service, source))
      return { target: "/usr/local/etc/php/conf.d/zzz-lando-my-custom.ini", companion: false };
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
