interface ProtectedFixture {
  readonly root: string;
  readonly device: bigint;
  readonly inode: bigint;
  readonly missing?: true;
  readonly checkpoint?: (point: "before-root" | "after-root" | "before-link" | "after-link") => void;
}

let fixture: ProtectedFixture | undefined;

export const protectedFixture = (): ProtectedFixture | undefined => fixture;

/** Only the private fixture entry installs this capability. */
export const installProtectedFixture = (capability: ProtectedFixture): void => {
  if (fixture !== undefined) throw new Error("A protected fixture is already installed.");
  fixture = Object.freeze({ ...capability });
};
