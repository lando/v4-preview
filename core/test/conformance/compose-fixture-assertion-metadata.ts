export type ComposePlanAssertion =
  | "artifact-build"
  | "artifact-ref"
  | "configs"
  | "secrets"
  | "dependencies"
  | "direct"
  | "environment"
  | "healthcheck"
  | "internal-endpoints"
  | "networks"
  | "published-endpoints"
  | "tmpfs"
  | "volumes";

export interface ComposeFixtureAssertionMetadata {
  readonly assertion: ComposePlanAssertion;
  readonly configTarget?: string;
}

export const COMPOSE_FIXTURE_ASSERTIONS: Readonly<Record<string, ComposeFixtureAssertionMetadata>> = {
  build: { assertion: "artifact-build" },
  command: { assertion: "direct" },
  configs: { assertion: "configs" },
  depends_on: { assertion: "dependencies" },
  entrypoint: { assertion: "direct" },
  env_file: { assertion: "environment" },
  environment: { assertion: "environment" },
  expose: { assertion: "internal-endpoints" },
  healthcheck: { assertion: "healthcheck" },
  image: { assertion: "artifact-ref" },
  init: { assertion: "direct" },
  networks: { assertion: "networks" },
  ports: { assertion: "published-endpoints" },
  pull_policy: { assertion: "direct" },
  secrets: { assertion: "secrets" },
  tmpfs: { assertion: "tmpfs" },
  user: { assertion: "direct" },
  volumes: { assertion: "volumes" },
  working_dir: { assertion: "direct" },
};
