import { pinnedAction } from "./action-pins.ts";

// On Windows the restored executable can land on a different drive than HOME.
export const setupBunAction = `uses: ${pinnedAction("oven-sh/setup-bun")}
        with:
          bun-version-file: .bun-version
          no-cache: true`;

export const setupBunStep = `      - name: Setup Bun
        ${setupBunAction}`;

export const setupBunSteps = `${setupBunStep}

      - name: Install dependencies
        run: bun install --frozen-lockfile`;
