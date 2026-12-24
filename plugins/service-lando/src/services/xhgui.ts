import { PortablePath, sameImageReference } from "@lando/sdk/schema";
import { XhguiServiceConfig } from "@lando/sdk/schema/services/xhgui";
import type { ServiceFeatureContext, ServiceFeatureDefinition, ServiceType } from "@lando/sdk/services";
import { Effect } from "effect";
import { IMAGE_DEFAULT_EXTRA_ARGS_REMEDIATION } from "./_extra-args.ts";
import {
  commandHealthcheck,
  rootIdentity,
  serviceFeatureApply,
  serviceTypeResolve,
} from "./_feature-helpers.ts";
import { addInlineFileMounts } from "./_inline-mounts.ts";
import {
  type ListenerContract,
  assertListenerConfig,
  imageAuthority,
  primaryPortSelector,
  servicePortEndpoints,
} from "./_port-helpers.ts";
import { applyAuthoredProcessFields } from "./_process-helpers.ts";

export const XHGUI_IMAGE = "ghcr.io/perftools/xhgui:0.26";
export const XHGUI_FEATURE_ID = "service-lando.xhgui" as const;

const FPM_PORT = 9000;
const NGINX_SITE_PATH = "/etc/nginx/http.d/default.conf";
export const XHGUI_LISTENER = {
  port: 80,
  daemon: "XHGui",
  when: "All XHGui services; custom images, builds, and mounts over the nginx site own their listener",
  reserved: [{ port: FPM_PORT, use: "PHP-FPM" }],
  image: { setting: (port: number) => `listen ${port};`, file: NGINX_SITE_PATH },
} as const satisfies ListenerContract;

export const XHGUI_DATA_TARGET = "/var/lib/xhgui";
const PHP_INI_DIR = "/usr/local/share/lando/php";

/**
 * The image's own site, which listens on port 80 only and reaches PHP-FPM through the host name
 * `xhgui`. This one follows `port:` and works under any service name.
 */
const nginxSite = (port: number): string => `server {
    listen ${port};
    root /var/www/xhgui/webroot;
    index index.php;

    # A profile of a large request is many megabytes.
    client_max_body_size 100M;
    client_body_buffer_size 1M;

    # Uploads come straight from the app's PHP services. The router marks what it forwards with this
    # header, so a web page open in the developer's browser cannot add profiles.
    location ~ /run/import {
        if ($http_x_forwarded_host) {
            return 403;
        }
        try_files $uri /index.php?$args;
    }

    location / {
        try_files $uri $uri/ /index.php?$args;
    }

    location ~ \\.php$ {
        try_files $uri =404;
        include fastcgi_params;
        fastcgi_param SCRIPT_FILENAME $document_root$fastcgi_script_name;
        fastcgi_index index.php;
        fastcgi_pass 127.0.0.1:${FPM_PORT};
    }
}
`;

const selectPort = primaryPortSelector(XHGUI_LISTENER);

const applyXhguiFeature = (ctx: ServiceFeatureContext): void => {
  const service = ctx.normalizedConfig;
  const port = selectPort(service);
  ctx.setArtifact({ kind: "ref", ref: service.image ?? XHGUI_IMAGE });
  const defaults = {
    XHGUI_SAVE_HANDLER: "pdo",
    XHGUI_PDO_DSN: `sqlite:${XHGUI_DATA_TARGET}/xhgui.sqlite`,
    // The leading colon keeps the image's own directory, whose name changes with its PHP version.
    PHP_INI_SCAN_DIR: `:${PHP_INI_DIR}`,
  };
  for (const [name, value] of Object.entries(defaults)) {
    if (service.environment?.[name] === undefined) ctx.addEnv(name, value);
  }
  // XHGui's PHP workers run as www-data while the container starts as root.
  ctx.addStorage(
    {
      store: ctx.serviceStoreName("xhgui-data"),
      target: PortablePath.make(XHGUI_DATA_TARGET),
      readOnly: false,
    },
    { owner: "each-writer" },
  );
  const mounted = addInlineFileMounts(ctx, [
    { target: NGINX_SITE_PATH, content: nginxSite(port) },
    // Importing one large profile needs more than PHP's default limit.
    { target: `${PHP_INI_DIR}/zz-lando-xhgui.ini`, content: "memory_limit = -1\n" },
  ]);
  // A custom image still gets the site file, but nothing says its server reads it.
  const ownsImage =
    !(service.build !== undefined && "context" in service.build) &&
    (service.image === undefined || sameImageReference(service.image, XHGUI_IMAGE));
  if (!ownsImage || !mounted.includes(NGINX_SITE_PATH))
    ctx.setListenerAuthority(imageAuthority(XHGUI_LISTENER, port));
  // The run list reads the database, so this fails when either the site or its storage is broken.
  ctx.setHealthcheck(commandHealthcheck(["wget", "-q", "-O", "/dev/null", `http://127.0.0.1:${port}/`], 30));
  applyAuthoredProcessFields(ctx);
};

export const xhguiServiceFeature: ServiceFeatureDefinition = {
  id: XHGUI_FEATURE_ID,
  priority: 600,
  declareEndpoints: (ctx) =>
    Effect.sync(() =>
      servicePortEndpoints(ctx, { port: selectPort(ctx.normalizedConfig), protocol: "http" }),
    ),
  apply: serviceFeatureApply(XHGUI_FEATURE_ID, "XHGui service feature failed to apply", applyXhguiFeature),
};

export const xhguiServiceType: ServiceType = {
  id: "xhgui",
  name: "xhgui",
  base: "lando",
  plannedPort: selectPort,
  extraArgsRemediation: IMAGE_DEFAULT_EXTRA_ARGS_REMEDIATION("XHGui environment"),
  // ghcr.io/perftools/xhgui:0.26 sets no USER; its PHP-FPM pool runs as www-data, 82:82.
  identity: rootIdentity({ "www-data": "/home/www-data" }),
  schema: XhguiServiceConfig,
  resolve: ({ service }) =>
    serviceTypeResolve("xhgui", "XHGui service type failed to resolve", () => {
      assertListenerConfig(service, XHGUI_LISTENER);
      return {
        base: "lando",
        normalizedConfig: { ...service, type: "xhgui", appMount: false },
        features: [{ id: XHGUI_FEATURE_ID }],
      };
    }),
};
