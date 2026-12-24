export interface PeclBuild {
  readonly name: string;
  readonly version: string;
  /** Directory below the release's own one that holds `config.m4`. */
  readonly sourceDir?: string;
  /** `./configure` arguments, as shell text. */
  readonly configure?: ReadonlyArray<string>;
  /** File name in PHP's scan directory; the official helper's own name when omitted. */
  readonly iniName?: string;
}

/** Where the host-acquired release tarball lands in the image. */
export const peclTarballPath = ({ name, version }: Pick<PeclBuild, "name" | "version">): string =>
  `/tmp/lando-${name}-${version}.tgz`;

/**
 * Shell commands that compile, install and enable one release tarball, then delete its files. The
 * official PHP images keep the compiler toolchain in a layer of their own, so removing it would free
 * no space and would break any later step that compiles an extension.
 */
export const peclBuildCommands = (build: PeclBuild): ReadonlyArray<string> => {
  const source = `/tmp/${build.name}-${build.version}`;
  const directory = build.sourceDir === undefined ? source : `${source}/${build.sourceDir}`;
  const configure = ["./configure", ...(build.configure ?? [])].join(" ");
  return [
    `tar -xzf ${peclTarballPath(build)} -C /tmp`,
    `( cd ${directory} && phpize && ${configure} && make -j"$(nproc)" && strip --strip-unneeded modules/*.so && make install )`,
    `docker-php-ext-enable ${build.iniName === undefined ? "" : `--ini-name ${build.iniName} `}${build.name}`,
    `rm -rf ${peclTarballPath(build)} ${source}`,
  ];
};
