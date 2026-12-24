/** Services Lando 3 ran without the app mounted. Everything it configured still pointed at `/app`. */
import { posix } from "node:path";
import { typeId } from "./catalog.ts";
import { volumeTarget } from "./compose-volume-entries.ts";
import { type V4Wire, asList, definesService, isAppMountDisabled } from "./lowering-contract.ts";

const SERVES_WEBROOT = /^(?:apache|nginx|php|tomcat)(?::|$)/u;
const EXPRESSION = /^\{\{\s*((?:(?!\}\}).)+?)\s*\}\}$/u;

/** Lando 4 reads a relative webroot from the app mount, so a service without one needs the whole path. */
export const absoluteWebroot = (webroot: string): string => {
  const expression = EXPRESSION.exec(webroot)?.[1];
  if (expression?.startsWith("path.resolve(") === true) return webroot;
  return expression === undefined
    ? posix.join("/app", webroot.replace(/^\/app(?=\/|$)/u, "")).replace(/(?<=.)\/$/u, "")
    : `{{ path.resolve("/app", ${expression}) }}`;
};

/** Lando 3 put `/app/` before every webroot, so `/web` was the project's `web`. Lando 4 reads it as a full path. */
export const lando3Webroot = (webroot: unknown): unknown =>
  typeof webroot === "string" && /^\/(?!app(?:\/|$))/u.test(webroot)
    ? webroot.replace(/^\/+/u, "") || "."
    : webroot;

/** The webroot to write for a service whose files so far are `below`, when it differs from theirs. */
export const unmountedWebroot = (patch: V4Wire, below: V4Wire): string | undefined => {
  if ((patch.appMount ?? below.appMount) !== false) return undefined;
  if (!SERVES_WEBROOT.test(String(patch.type ?? below.type))) return undefined;
  // Files that already run without the mount hold a path that works.
  if (patch.webroot === undefined && below.appMount === false && below.webroot !== undefined)
    return undefined;
  // A full path in a Lando 4 file already says where.
  if (patch.webroot === undefined && typeof below.webroot === "string" && below.webroot.startsWith("/"))
    return undefined;
  const webroot = patch.webroot ?? below.webroot ?? ".";
  return typeof webroot === "string" ? absoluteWebroot(webroot) : undefined;
};

/** Lando 4 sets up Tomcat's web root only in its own image, so an unmounted one of the app's own takes none. */
export const refusesWebroot = ({ type, appMount, image, build }: V4Wire): boolean =>
  typeId(type) === "tomcat" && appMount === false && definesService({ image, build });

/** Whether what a hook writes to `/app` stays in the container, because nothing is mounted there. */
export const keepsAppInContainer = (
  service: V4Wire,
  inherited: V4Wire | undefined,
  volumes: readonly unknown[],
): boolean => {
  if (service.api === 4) return false;
  if (!isAppMountDisabled(service) && !(service.app_mount === undefined && inherited?.appMount === false))
    return false;
  const mounts = [
    volumes,
    service.volumes,
    inherited?.volumes,
    inherited?.mounts,
    inherited?.storage,
  ].flatMap(asList);
  return !mounts.some((entry) => /^\/app(?:\/|$)/u.test(volumeTarget(entry)));
};
