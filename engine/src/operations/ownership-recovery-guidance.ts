import { unknownOwnerForgetCommand } from "@lando/container-runtime/provider-assembly";
import { destroyCommand } from "@lando/sdk/engine-placement";
import type { AbsolutePath, AppRef, ProviderId } from "@lando/sdk/schema";

/** `--root` reaches a user app only when its folder is gone. */
export const forgetOwnedCommand = (input: {
  readonly providerId: ProviderId;
  readonly root: AbsolutePath;
  readonly owner: Pick<AppRef, "kind" | "id"> | undefined;
  readonly rootExists: boolean | undefined;
}): string => {
  const { owner, root, providerId, rootExists } = input;
  switch (owner?.kind) {
    case undefined:
      return unknownOwnerForgetCommand(root, providerId);
    case "user": {
      const fromFolder = `From ${root}, run \`${destroyCommand(owner, providerId)}\``;
      const fromRoot = `run \`lando destroy --root ${root} --provider=${providerId} --keep-data --yes\``;
      if (rootExists === true) return fromFolder;
      if (rootExists === false) return `If that folder is gone, ${fromRoot}`;
      return `${fromFolder}, or ${fromRoot} if that folder is gone`;
    }
    case "global":
    case "scratch":
      return `Run \`${destroyCommand(owner, providerId)}\``;
  }
};
