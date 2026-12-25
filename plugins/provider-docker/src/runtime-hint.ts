import { type HostPlatform, hostPlatformFamily } from "@lando/sdk/schema";

/** A local Docker runtime recognized by the socket path it publishes. */
export interface DockerRuntime {
  readonly name: string;
  readonly vmMediated: boolean;
  /** Its VM routes `host.docker.internal` to the host loopback, where the agent relay broker listens. */
  readonly hostGateway: boolean;
  readonly startCommand?: string;
}

const DOCKER_ENGINE: DockerRuntime = {
  name: "Docker Engine",
  vmMediated: false,
  hostGateway: false,
  startCommand: "sudo systemctl start docker",
};

const socketPath = (endpoint: string): string =>
  (endpoint.startsWith("unix://") ? endpoint.slice("unix://".length) : endpoint).replaceAll("\\", "/");

/** Returns undefined for an endpoint no known runtime publishes; callers must not guess one. */
export const dockerRuntimeForEndpoint = (
  endpoint: string,
  platform: HostPlatform,
): DockerRuntime | undefined => {
  const path = socketPath(endpoint);
  const colimaProfile = /(?:^|\/)\.colima\/([^/]+)\/docker\.sock$/u.exec(path)?.[1];
  if (colimaProfile !== undefined) {
    return {
      name: "Colima",
      vmMediated: true,
      hostGateway: false,
      startCommand: colimaProfile === "default" ? "colima start" : `colima start --profile ${colimaProfile}`,
    };
  }
  const limaInstance = /(?:^|\/)\.lima\/([^/]+)\/sock\/docker\.sock$/u.exec(path)?.[1];
  if (limaInstance !== undefined) {
    return {
      name: "Lima",
      vmMediated: true,
      hostGateway: false,
      startCommand: `limactl start ${limaInstance}`,
    };
  }
  if (/(?:^|\/)\.orbstack\/run\/docker\.sock$/u.test(path)) {
    return { name: "OrbStack", vmMediated: true, hostGateway: false, startCommand: "orb start" };
  }
  if (/(?:^|\/)\.rd\/docker\.sock$/u.test(path)) {
    return { name: "Rancher Desktop", vmMediated: true, hostGateway: false };
  }
  if (/(?:^|\/)\.docker\/(?:run|desktop)\//u.test(path)) {
    return { name: "Docker Desktop", vmMediated: true, hostGateway: true };
  }
  if (hostPlatformFamily(platform) === "linux" && /^\/run\/user\/\d+\/docker\.sock$/u.test(path)) {
    return {
      name: "rootless Docker",
      vmMediated: false,
      hostGateway: false,
      startCommand: "systemctl --user start docker",
    };
  }
  // On WSL this socket may be Docker Desktop's integration, so only native Linux names the engine.
  if (platform === "linux" && (path === "/var/run/docker.sock" || path === "/run/docker.sock")) {
    return DOCKER_ENGINE;
  }
  return undefined;
};

const DOCKER_DOCTOR = "Run `lando doctor --provider=docker` to see which endpoint Lando resolved and why.";

/** For a running engine whose socket or named pipe refuses this user. */
export const dockerSocketAccessRemediation = (endpoint: string, platform: HostPlatform): string => {
  const runtime = dockerRuntimeForEndpoint(endpoint, platform);
  const podman = /\/podman[^/]*$/iu.test(socketPath(endpoint));
  // Podman and every other runtime Lando recognizes give each user a private socket, which no group opens.
  if (podman || (runtime !== undefined && runtime !== DOCKER_ENGINE)) {
    const name = runtime?.name ?? "Podman";
    return `Your user can't open the ${name} socket. If \`DOCKER_HOST\` or your Docker context names another user's socket, switch to your own. Otherwise run Lando as the user that started ${name}. Then retry. ${DOCKER_DOCTOR}`;
  }
  switch (hostPlatformFamily(platform)) {
    case "linux":
      return `Your user can't open the Docker socket. Add it to the \`docker\` group (\`sudo usermod -aG docker "$USER"\`), sign out and back in, then retry. Or use a rootless Docker engine, which needs no group. ${DOCKER_DOCTOR}`;
    case "win32":
      return `Your user can't open the Docker named pipe. Add it to the \`docker-users\` group, sign out and back in, then retry. ${DOCKER_DOCTOR}`;
    case "darwin":
      return `Your user can't open the Docker socket. Start Docker as the same user that runs Lando, then retry. ${DOCKER_DOCTOR}`;
  }
};

export const unreachableDockerRemediation = (endpoint: string, platform: HostPlatform): string => {
  const runtime = dockerRuntimeForEndpoint(endpoint, platform);
  const start =
    runtime === undefined
      ? "Start Docker Desktop or Docker Engine"
      : runtime.startCommand === undefined
        ? `Start ${runtime.name}`
        : `Start ${runtime.name} (\`${runtime.startCommand}\`)`;
  // The endpoint stays out of this text: a DOCKER_HOST or context URL can carry credentials.
  return `${start}, then retry. ${DOCKER_DOCTOR}`;
};
