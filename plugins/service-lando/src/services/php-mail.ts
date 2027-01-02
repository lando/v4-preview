import { CONTAINER_HELPER_SENDMAIL_EXECUTABLE } from "@lando/container-runtime/container-helper";
import { PortablePath, type ServiceConfig, parseShortVolume } from "@lando/sdk/schema";
import type { ServiceMountIntent } from "@lando/sdk/services";
import { assertMountTargetFree } from "./_settings-file.ts";

/** Every path the service's own mounts claim. App features see the config, not the compiled mounts. */
const authoredMountTargets = ({ mounts, volumes, storage, tmpfs, configs }: ServiceConfig) => [
  ...[...(mounts ?? []), ...(volumes ?? [])].map((entry) =>
    typeof entry === "string" ? parseShortVolume(entry).target : entry.target,
  ),
  ...(storage ?? []).map((entry) => (typeof entry === "string" ? entry : entry.target)),
  ...(tmpfs ?? []).map((entry) => entry.split(":", 1)[0] ?? entry),
  ...(configs ?? []).map(({ source, target }) => target ?? `/${source}`),
];

/**
 * The ini file that hands PHP's `mail()` to Lando's container helper. It sorts after
 * `configFiles.php` and before `ini:`. The address is literal because PHP-FPM clears
 * the environment of its workers.
 */
export const phpMailMount = (input: {
  readonly directory: string;
  readonly sender: string;
  readonly config: ServiceConfig;
  readonly mail: { readonly host: string; readonly port: number };
}): ServiceMountIntent => {
  const { directory, mail } = input;
  const target = `${directory}/zz-lando-mailpit.ini`;
  assertMountTargetFree({
    path: [],
    target,
    holds: `points PHP's mail at ${mail.host}`,
    authoredMounts: authoredMountTargets(input.config).map((target) => ({ target })),
    suggestion: `Mount individual files into ${directory} instead of the directory, or leave ${input.sender} out of ${mail.host}'s mailFrom by listing other services or setting it to false.`,
  });
  return {
    type: "inline",
    target: PortablePath.make(target),
    content: `sendmail_path = "${CONTAINER_HELPER_SENDMAIL_EXECUTABLE} sendmail --host ${mail.host} --port ${mail.port} -t -i"\n`,
    mode: 0o444,
    readOnly: true,
  };
};
