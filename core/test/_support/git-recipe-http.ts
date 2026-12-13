import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startGitHttpServer } from "./git-http-server.ts";
import { createGitRepository } from "./git-repository.ts";
import { withEnvVar } from "./temp-cwd.ts";

export const FIRST = "services: {}\n# first\n";
export const MIDDLE = "services: {}\n# non-tip, untagged commit\n";
export const TIP = "services: {}\n# default branch tip\n";
const RECIPE = `id: remote-recipe
title: Remote Recipe
description: A git sourced recipe.
version: 0.1.0
config:
  runtime: 4
  services:
    cache:
      type: redis
`;

export const withGitRecipeRepository = async (
  body: (fixture: {
    readonly root: string;
    readonly server: ReturnType<typeof startGitHttpServer>;
    readonly repository: Awaited<ReturnType<typeof createGitRepository>>;
  }) => Promise<void>,
): Promise<void> => {
  const root = await mkdtemp(join(tmpdir(), "lando-git-http-"));
  const server = startGitHttpServer(root, { "old.git": "remote.git" });
  try {
    const repository = await createGitRepository(root, "remote.git", [
      { kind: "commit", files: { "fragment.yml": FIRST }, message: "first" },
      { kind: "git", args: ["tag", "-a", "v1", "-m", "annotated"] },
      { kind: "git", args: ["tag", "v1-lightweight"] },
      { kind: "git", args: ["branch", "release"] },
      { kind: "commit", files: { "fragment.yml": MIDDLE, "recipe.yml": RECIPE }, message: "middle" },
      {
        kind: "commit",
        files: { "fragment.yml": TIP, "recipe.yml": RECIPE.replace("type: redis", "type: mailpit") },
        message: "tip",
      },
    ]);
    const config = join(root, "global.gitconfig");
    await writeFile(config, "[core]\n autocrlf = true\n[protocol]\n version = 2\n[http]\n proxy =\n");
    await withEnvVar("GIT_CONFIG_NOSYSTEM", "1", () =>
      withEnvVar("GIT_CONFIG_COUNT", "0", () =>
        withEnvVar("GIT_CONFIG_GLOBAL", config, () => body({ root, server, repository })),
      ),
    );
  } finally {
    await server.stop();
    await rm(root, { recursive: true, force: true });
  }
};
