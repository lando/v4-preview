import type { ServiceFeatureDefinition } from "@lando/sdk/services";

import { adminerServiceFeature } from "../services/adminer.ts";
import { apacheServiceFeature } from "../services/apache.ts";
import { composeServiceFeature } from "../services/compose.ts";
import { desktopServiceFeature } from "../services/desktop.ts";
import { dotnetServiceFeature } from "../services/dotnet.ts";
import { elasticsearchServiceFeature } from "../services/elasticsearch.ts";
import { goServiceFeature } from "../services/go.ts";
import { landoServiceFeature } from "../services/lando.ts";
import { localstackServiceFeature } from "../services/localstack.ts";
import { mailhogServiceFeature } from "../services/mailhog.ts";
import { mailpitServiceFeature } from "../services/mailpit.ts";
import { mariadbServiceFeature } from "../services/mariadb.ts";
import { meilisearchServiceFeature } from "../services/meilisearch.ts";
import { memcachedServiceFeature } from "../services/memcached.ts";
import { minioServiceFeature } from "../services/minio.ts";
import { mongodbServiceFeature } from "../services/mongodb.ts";
import { mssqlServiceFeature } from "../services/mssql.ts";
import { mysqlServiceFeature } from "../services/mysql.ts";
import { nginxServiceFeature } from "../services/nginx.ts";
import { nodeServiceFeature } from "../services/node.ts";
import { nodePackageCacheFeature } from "../services/node-package-cache.ts";
import { opensearchServiceFeature } from "../services/opensearch.ts";
import { phpServiceFeature } from "../services/php.ts";
import { phpmyadminServiceFeature } from "../services/phpmyadmin.ts";
import { postgresServiceFeature } from "../services/postgres.ts";
import { pythonServiceFeature } from "../services/python.ts";
import { rabbitmqServiceFeature } from "../services/rabbitmq.ts";
import { redisServiceFeature } from "../services/redis.ts";
import { rubyServiceFeature } from "../services/ruby.ts";
import { solrServiceFeature } from "../services/solr.ts";
import { staticServiceFeature } from "../services/static.ts";
import { tomcatServiceFeature } from "../services/tomcat.ts";
import { valkeyServiceFeature } from "../services/valkey.ts";
import { varnishServiceFeature } from "../services/varnish.ts";
import { landoAppMountFeature } from "./app-mount.ts";
import { landoBootFeature } from "./boot.ts";
import { landoCertsFeature } from "./certs.ts";
import { landoEnvFeature } from "./env.ts";
import { landoGpgAgentFeature } from "./gpg-agent.ts";
import { landoHealthcheckFeature } from "./healthcheck.ts";
import { landoHostProxyFeature } from "./host-proxy.ts";
import { landoSecurityFeature } from "./security.ts";
import { landoSshAgentFeature } from "./ssh-agent.ts";
import { landoStorageFeature } from "./storage.ts";
import { landoUserFeature } from "./user.ts";
import { landoUserIdFeature } from "./user-id.ts";

export {
  landoAppMountFeature,
  landoBootFeature,
  landoCertsFeature,
  landoEnvFeature,
  landoGpgAgentFeature,
  landoHealthcheckFeature,
  landoHostProxyFeature,
  landoSecurityFeature,
  landoSshAgentFeature,
  landoStorageFeature,
  landoUserFeature,
  landoUserIdFeature,
};

const definitions: ReadonlyArray<ServiceFeatureDefinition> = [
  landoBootFeature,
  landoUserIdFeature,
  landoGpgAgentFeature,
  landoStorageFeature,
  landoEnvFeature,
  landoAppMountFeature,
  landoHealthcheckFeature,
  landoCertsFeature,
  landoSecurityFeature,
  landoSshAgentFeature,
  landoHostProxyFeature,
  landoUserFeature,
  apacheServiceFeature,
  composeServiceFeature,
  desktopServiceFeature,
  dotnetServiceFeature,
  elasticsearchServiceFeature,
  goServiceFeature,
  landoServiceFeature,
  localstackServiceFeature,
  mailhogServiceFeature,
  mailpitServiceFeature,
  mariadbServiceFeature,
  meilisearchServiceFeature,
  memcachedServiceFeature,
  minioServiceFeature,
  mongodbServiceFeature,
  mssqlServiceFeature,
  mysqlServiceFeature,
  nginxServiceFeature,
  nodeServiceFeature,
  nodePackageCacheFeature,
  opensearchServiceFeature,
  phpServiceFeature,
  adminerServiceFeature,
  phpmyadminServiceFeature,
  postgresServiceFeature,
  pythonServiceFeature,
  rabbitmqServiceFeature,
  redisServiceFeature,
  rubyServiceFeature,
  solrServiceFeature,
  staticServiceFeature,
  tomcatServiceFeature,
  valkeyServiceFeature,
  varnishServiceFeature,
];

export const serviceFeatures: ReadonlyMap<string, ServiceFeatureDefinition> = new Map(
  definitions.map((definition) => [definition.id, definition]),
);

export const SERVICE_FEATURE_IDS: ReadonlyArray<string> = definitions.map((definition) => definition.id);
