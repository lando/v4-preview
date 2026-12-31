/**
 * An app's own web server files, `config.server` and `config.vhosts`. Lando 4 starts its web servers with settings
 * of its own, so a file takes effect only where they still read it. Conversion does not see what is in the file.
 */
import { serviceLeafCertificatePaths } from "@lando/sdk/certificates";
import { type V4Wire, asList } from "./lowering-contract.ts";
import { mapping } from "./recipe-layer-choices.ts";

type WebServerKey = "server" | "vhosts";

/** The server that answers for the service: PHP with `via: nginx` has it on another one. */
export type WebServer =
  | { readonly id: "apache"; readonly hasOwnImage: boolean; readonly hasSsl: boolean }
  | { readonly id: "nginx"; readonly service: string; readonly php?: string }
  | { readonly id: "php" };

export interface WebServerFile {
  readonly kind: "needs-review" | "dropped" | "rewritten";
  readonly message: string;
  readonly remediation: string;
  /** What makes the server read the file. Without it, nothing would. */
  readonly patch?: V4Wire;
}

export const isWebServerKey = (key: string): key is WebServerKey => key === "server" || key === "vhosts";

const HTTPD_CONF = "/usr/local/apache2/conf/httpd.conf";

const APACHE_SITES = {
  php: "/etc/apache2/sites-enabled/000-default.conf",
  apache: "/usr/local/apache2/conf/extra/httpd-vhosts.conf",
} as const;

/** Whether a service has an app's own site where its Apache reads it. */
export const hasOwnApacheSite = ({ mounts }: V4Wire): boolean =>
  asList(mounts).some((mount) => Object.values<unknown>(APACHE_SITES).includes(mapping(mount).target));

/** Apache reads the file as it was written. `load` turns on what Lando 3's Apache had and Lando 4's leaves off. */
const read = (
  id: keyof typeof APACHE_SITES,
  source: string,
  load: string,
  hasSsl: boolean,
): WebServerFile => {
  const target = APACHE_SITES[id];
  return {
    ...(hasSsl
      ? {
          kind: "needs-review",
          message: `Mounted vhosts read-only at ${target}. Lando 4 has no certificate in /certs, and Apache doesn't start when the file names one.`,
          remediation:
            "Remove the <VirtualHost> on port 443 from the file, if it has one. Lando's router serves HTTPS for the app's URLs.",
        }
      : {
          kind: "rewritten",
          message: `Mounted vhosts read-only at ${target}. Lando's router serves HTTPS for it, as in Lando 3, so tls.cert is false.`,
          remediation: "Review the generated service fields before starting the app.",
        }),
    patch: {
      mounts: [{ type: "bind", source, target, readOnly: true }],
      build: { artifact: [{ user: "root", run: load }] },
    },
  };
};

export const webServerFile = (key: WebServerKey, source: string, server: WebServer): WebServerFile => {
  if (server.id === "nginx") {
    const { php, service } = server;
    const { certPath, keyPath } = serviceLeafCertificatePaths(service);
    const snippet = `Save extra locations or rewrites without the server block in a hidden file such as .lando-locations.conf so nginx does not serve the file. Set services.${service}.configFiles.server to its app-relative path.`;
    return key === "server"
      ? {
          kind: "needs-review",
          message:
            "Lando 4 starts nginx with its own main configuration, so this file isn't mounted and none of it applies.",
          remediation: `${snippet} Put HTTP-wide settings such as gzip or add_header in a separate file and mount it on ${service} at /etc/nginx/conf.d/extra.conf. Leave out what Lando sets itself, such as keepalive_timeout: nginx doesn't start when a setting is there twice.`,
        }
      : {
          kind: "needs-review",
          message:
            "Lando 4's own nginx server block answers the app's URLs, so this file isn't mounted and none of it applies.",
          remediation: `${snippet} For a complete site, edit a copy of the original file. Mount it on ${service} at /etc/nginx/conf.d/default.conf once it says: listen 80 default_server; your web root, such as /app/web, for {{LANDO_WEBROOT}}; ${php === undefined ? "" : `${php}:9000 for fpm:9000; /etc/nginx/fastcgi_params for fastcgi_params; `}and, with tls.cert: true on ${service}, ${certPath} and ${keyPath} for the files in /certs.`,
        };
  }
  if (server.id === "php")
    return key === "server"
      ? {
          kind: "dropped",
          message: "Lando 3 had no server file for PHP with Apache, so nothing read this one.",
          remediation: "No action is needed.",
        }
      : read(
          "php",
          source,
          // A later file can give the service an image without it.
          "if command -v a2enmod >/dev/null; then a2enmod headers expires; fi",
          // PHP's Apache reads the block for port 443 only with mod_ssl.
          false,
        );
  if (server.hasOwnImage)
    return {
      kind: "needs-review",
      message:
        "Lando 3 mounted this file where its own Apache image read it. This service has another image, so it isn't mounted and none of it applies.",
      remediation: "Mount it where the service's own image reads it.",
    };
  return key === "server"
    ? {
        kind: "needs-review",
        message:
          "Lando 4 starts Apache with its own httpd.conf, so this file isn't mounted and none of it applies.",
        remediation: `Put the settings you still need in a file of their own, such as conf/extra.conf, and load it with a build.artifact step that runs as root: echo "Include /app/conf/extra.conf" >> ${HTTPD_CONF}`,
      }
    : read(
        "apache",
        source,
        // Lando 3 loaded mod_expires, and Lando 4 loads mod_headers.
        `if [ -f ${HTTPD_CONF} ]; then sed -i 's|^#\\(Include conf/extra/httpd-vhosts.conf\\)|\\1|; s|^#\\(LoadModule expires_module\\)|\\1|' ${HTTPD_CONF}; fi`,
        server.hasSsl,
      );
};
