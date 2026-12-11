import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeDiskBackend, makeManagedFileService } from "@lando/managed-file/service";
import { ManagedFileService } from "@lando/sdk/services";
import { Effect } from "effect";
import {
  AGENT_SKILLS_SKILL_PATH,
  agentSkillManagedFiles,
  resolveAgentSkillsAppRoot,
  updateAgentSkills,
} from "../../src/operations/agent-skills.ts";

for (const source of ["explicit", "discovered"] as const) {
  test(`updates owned content through the canonical root after ${source} parent-alias installation`, async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "lando-skills-update-alias-")));
    const parent = join(root, "parent");
    const app = join(parent, "app");
    const alias = join(root, "alias");
    await mkdir(app, { recursive: true });
    await symlink(parent, alias, "dir");
    await writeFile(join(app, ".lando.yml"), "name: alias-app\nservices: {}\n");
    try {
      const backend = await Effect.runPromise(makeDiskBackend({ defaultBase: () => root }));
      const service = await Effect.runPromise(makeManagedFileService(backend));
      const aliasRoot = await Effect.runPromise(
        resolveAgentSkillsAppRoot(
          source === "explicit" ? { appRoot: join(alias, "app") } : { cwd: join(alias, "app") },
        ),
      );
      await Effect.runPromise(
        Effect.scoped(
          service.apply(
            agentSkillManagedFiles(aliasRoot).map((file) => ({
              ...file,
              content: { kind: "text" as const, value: "prior owned pack\n" },
            })),
          ),
        ),
      );

      const result = await Effect.runPromise(
        updateAgentSkills({ cwd: app }).pipe(Effect.provideService(ManagedFileService, service)),
      );

      expect(result.entries).toMatchObject([{ path: AGENT_SKILLS_SKILL_PATH, action: "update" }]);
      const content = await readFile(join(app, AGENT_SKILLS_SKILL_PATH), "utf8");
      expect(content.startsWith("---\nname: lando\n")).toBe(true);
      expect(content).not.toContain("prior owned pack");
      expect(aliasRoot).toBe(app);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
}
