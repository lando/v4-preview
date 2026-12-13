import { AbsolutePath, type ContainerHelperArtifact } from "@lando/sdk/schema";

/** An artifact record for `path` that tests can hand to code that only copies or mounts it. */
export const stubContainerHelper = (path: string): ContainerHelperArtifact => ({
  target: { os: "linux", arch: "x64" },
  digest: "0".repeat(64),
  path: AbsolutePath.make(path),
});
