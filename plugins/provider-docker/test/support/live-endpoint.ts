import { type DockerEndpoint, resolveDockerHost } from "@lando/provider-docker";
import { Result } from "effect";

/** The endpoint a live suite's socket variable names, reached as the provider reaches a test socket. */
export const liveDockerEndpoint = (host: string): DockerEndpoint =>
  Result.getOrThrow(resolveDockerHost({ platform: "linux", env: { LANDO_TEST_DOCKER_SOCKET: host } }));
