import { definePlugin } from "@lando/sdk/plugins";
import { PluginManifest, type ServiceConfig } from "@lando/sdk/schema";
import { DOTNET_SERVICE_VERSIONS } from "@lando/sdk/schema/services/dotnet";
import type { ServiceFeatureDefinition, ServiceType } from "@lando/sdk/services";
import { type Effect, Layer, Schema } from "effect";
import packageJson from "../package.json";

import { appFeatures } from "./app-features/index.ts";
import { SERVICE_FEATURE_IDS, serviceFeatures as bundledServiceFeatures } from "./features/index.ts";
import mailpitGlobalService from "./global-services/mailpit.ts";
import { buildServiceTypeFacts } from "./service-type-facts.ts";
import { adminer6ServiceType, adminerServiceType } from "./services/adminer.ts";
import { apacheServiceType } from "./services/apache.ts";
import { composeServiceType } from "./services/compose.ts";
import { desktopServiceType } from "./services/desktop.ts";
import { dotnetServiceType, makeDotnetServiceType } from "./services/dotnet.ts";
import { elasticsearch8ServiceType, elasticsearchServiceType } from "./services/elasticsearch.ts";
import { SUPPORTED_GO_VERSIONS, makeGoServiceType } from "./services/go.ts";
import { landoServiceType } from "./services/lando.ts";
import { localstackServiceType } from "./services/localstack.ts";
import { mailhogServiceType } from "./services/mailhog.ts";
import { mailpitServiceType } from "./services/mailpit.ts";
import { mariadbServiceType } from "./services/mariadb.ts";
import { meilisearch1ServiceType, meilisearchServiceType } from "./services/meilisearch.ts";
import { memcachedServiceType } from "./services/memcached.ts";
import { minioServiceType } from "./services/minio.ts";
import { mongodbServiceType } from "./services/mongodb.ts";
import { mssql2019ServiceType, mssql2022ServiceType, mssqlServiceType } from "./services/mssql.ts";
import { mysqlServiceType } from "./services/mysql.ts";
import { nginxServiceType } from "./services/nginx.ts";
import {
  node22ServiceType,
  node24ServiceType,
  node26ServiceType,
  nodeLtsServiceType,
  nodeServiceType,
} from "./services/node.ts";
import { opensearch2ServiceType, opensearchServiceType } from "./services/opensearch.ts";
import {
  php81ServiceType,
  php82ServiceType,
  php83ServiceType,
  php84ServiceType,
  php85ServiceType,
  php86ServiceType,
} from "./services/php.ts";
import {
  phpmyadmin5ServiceType,
  phpmyadminLatestServiceType,
  phpmyadminServiceType,
} from "./services/phpmyadmin.ts";
import { postgresServiceType } from "./services/postgres.ts";
import { SUPPORTED_PYTHON_VERSIONS, makePythonServiceType } from "./services/python.ts";
import { rabbitmq3ServiceType, rabbitmq4ServiceType, rabbitmqServiceType } from "./services/rabbitmq.ts";
import { redisServiceType } from "./services/redis.ts";
import { SUPPORTED_RUBY_VERSIONS, makeRubyServiceType } from "./services/ruby.ts";
import { solr9ServiceType, solrServiceType } from "./services/solr.ts";
import { staticCaddyServiceType, staticNginxServiceType } from "./services/static.ts";
import {
  tomcat10ServiceType,
  tomcat11ServiceType,
  tomcat9ServiceType,
  tomcatServiceType,
} from "./services/tomcat.ts";
import { valkeyServiceType } from "./services/valkey.ts";
import { varnish6ServiceType, varnish7ServiceType, varnishServiceType } from "./services/varnish.ts";
import { xhguiServiceType } from "./services/xhgui.ts";

export const PLUGIN_NAME = "@lando/service-lando" as const;

export * from "./services/index.ts";

const catalogEntry = (type: ServiceType) => [type.id, type] as const;

export const serviceTypes: ReadonlyMap<string, ServiceType> = new Map<string, ServiceType>([
  ["apache", apacheServiceType],
  ["compose", composeServiceType],
  ["desktop", desktopServiceType],
  ["dotnet", dotnetServiceType],
  ...DOTNET_SERVICE_VERSIONS.map((version) => catalogEntry(makeDotnetServiceType(version))),
  ["elasticsearch", elasticsearchServiceType],
  ["elasticsearch:8", elasticsearch8ServiceType],
  ...SUPPORTED_GO_VERSIONS.map((version) => catalogEntry(makeGoServiceType(version))),
  ["lando", landoServiceType],
  ["localstack", localstackServiceType],
  ["mailhog", mailhogServiceType],
  ["mailpit", mailpitServiceType],
  ["mariadb", mariadbServiceType],
  ["meilisearch", meilisearchServiceType],
  ["meilisearch:1", meilisearch1ServiceType],
  ["memcached", memcachedServiceType],
  ["minio", minioServiceType],
  ["mongodb", mongodbServiceType],
  ["mssql", mssqlServiceType],
  ["mssql:2019", mssql2019ServiceType],
  ["mssql:2022", mssql2022ServiceType],
  ["mysql", mysqlServiceType],
  ["nginx", nginxServiceType],
  ["node", nodeServiceType],
  ["node:lts", nodeLtsServiceType],
  ["node:22", node22ServiceType],
  ["node:24", node24ServiceType],
  ["node:26", node26ServiceType],
  ["opensearch", opensearchServiceType],
  ["opensearch:2", opensearch2ServiceType],
  ["php:8.1", php81ServiceType],
  ["php:8.2", php82ServiceType],
  ["php:8.3", php83ServiceType],
  ["php:8.4", php84ServiceType],
  ["php:8.5", php85ServiceType],
  ["php:8.6", php86ServiceType],
  ["adminer", adminerServiceType],
  ["adminer:6", adminer6ServiceType],
  ["phpmyadmin", phpmyadminServiceType],
  ["phpmyadmin:5", phpmyadmin5ServiceType],
  ["phpmyadmin:latest", phpmyadminLatestServiceType],
  ["postgres", postgresServiceType],
  ...SUPPORTED_PYTHON_VERSIONS.map((version) => catalogEntry(makePythonServiceType(version))),
  ["rabbitmq", rabbitmqServiceType],
  ["rabbitmq:3", rabbitmq3ServiceType],
  ["rabbitmq:4", rabbitmq4ServiceType],
  ["redis", redisServiceType],
  ...SUPPORTED_RUBY_VERSIONS.map((version) => catalogEntry(makeRubyServiceType(version))),
  ["solr", solrServiceType],
  ["solr:9", solr9ServiceType],
  ["static", staticNginxServiceType],
  ["static:nginx", staticNginxServiceType],
  ["static:caddy", staticCaddyServiceType],
  ["tomcat", tomcatServiceType],
  ["tomcat:9", tomcat9ServiceType],
  ["tomcat:10", tomcat10ServiceType],
  ["tomcat:11", tomcat11ServiceType],
  ["valkey", valkeyServiceType],
  ["varnish", varnishServiceType],
  ["varnish:6", varnish6ServiceType],
  ["varnish:7", varnish7ServiceType],
  ["xhgui", xhguiServiceType],
]);

export const services = Layer.empty;

export const serviceTypeFacts = () => buildServiceTypeFacts(serviceTypes);
export { listenerContracts } from "./service-type-facts.ts";

export const globalServices: ReadonlyMap<string, Effect.Effect<ServiceConfig>> = new Map([
  ["mailpit", mailpitGlobalService],
]);

export const serviceFeatures: ReadonlyMap<string, ServiceFeatureDefinition> = bundledServiceFeatures;

export {
  SERVICE_FEATURE_IDS,
  landoAppMountFeature,
  landoCertsFeature,
  landoEnvFeature,
  landoHealthcheckFeature,
  landoHostProxyFeature,
  landoSecurityFeature,
  landoStorageFeature,
  landoUserFeature,
  landoUserIdFeature,
} from "./features/index.ts";
export { appFeatures };

export const manifest = Schema.decodeSync(PluginManifest)({
  name: PLUGIN_NAME,
  version: packageJson.version,
  api: 4,
  requires: { "@lando/core": "^4.0.0" },
  description: "The opinionated `lando` service base.",
  enabled: true,
  contributes: {
    commands: [
      {
        id: "profile:list",
        summary: "List the PHP requests and scripts XHProf profiled, newest first.",
      },
      {
        id: "profile:show",
        summary: "Show which functions took the time in a PHP profile, and what called them.",
      },
    ],
    globalServices: [
      {
        id: "mailpit",
        module: "./src/global-services/mailpit.ts",
        enabledByDefault: true,
        requires: { providerCapabilities: ["sharedCrossAppNetwork"] },
        summary: "Global Mailpit SMTP capture server with web UI",
      },
    ],
    serviceTypes: [...serviceTypes.keys()],
    serviceFeatures: SERVICE_FEATURE_IDS,
    appFeatures: [
      "service-lando.mailpit.wire",
      "service-lando.php.db-client",
      "service-lando.adminer.wire",
      "service-lando.phpmyadmin.wire",
      "service-lando.nginx.php-fpm.wire",
      "service-lando.xhgui.wire",
    ],
  },
  entry: "./src/index.ts",
});

export const plugin = definePlugin({
  name: manifest.name,
  manifest,
  layer: services,
  serviceTypes,
  serviceFeatures,
  appFeatures,
  globalServices,
  commands: new Map([
    ["profile:list", () => import("./profile/commands/list.ts").then((module) => module.spec)],
    ["profile:show", () => import("./profile/commands/show.ts").then((module) => module.spec)],
  ]),
});
