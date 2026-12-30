# Performance report: reference vs native

- Platform: `Linux-6.18.33.2-microsoft-standard-WSL2-x86_64-with-glibc2.39`
- Reference: `~/projects/core4-worktrees/ts-oracle-main/core/dist/lando` (`4.0.0-dev+3d5eeee8d`), SHA-256 `11836466c0975e7ce44d9d6fc5715ecbb20fdcb655e2d546414c80bc15427994`, 283,814,416 installed bytes.
- Candidate: native stage `native/dist` built from blood `851b4376a9b6b4bcb0534ed0d648583a0e83f4a1` with Blood 0.0.26 and `LANDO_CORE_VERSION=4.0.0-dev+48d4e9187`, `lando` SHA-256 `db2c591141b0008477e8df5f58e4839800d713af2fed1cf9965408f273519919`.
- Sample counts: **20 fresh processes per binary per workload** (warmup 1 per binary). Percentiles are nearest rank. Peak RSS is `ru_maxrss` from `native/acceptance/measure.c` in KiB.
- Page-cache state: cold startup evicts the target executable with `posix_fadvise(POSIX_FADV_DONTNEED)` before every sample; warm workloads run one warmup invocation and leave the OS page cache in its normal state. No system-wide cache drop was performed (no root). No concurrent build/test workload was running; the lifecycle suite had finished and `syncthing.service` was active.
- Installed bytes walk regular files only (no symlinks or special files); the reference install is its single compiled executable, the candidate stage includes `lando` and its four license notices (`licenses/blood/*`, `licenses/llhttp/LICENSE-MIT`).
- Download bytes compress each installed file with gzip level 9 and zstd level 19 (`-T0`) and sum the compressed sizes. For the single-file reference this is the compressed binary; for the candidate it is the sum of the compressed files.
- Config read runs `app:config --format=json` in a fresh fixture app (`name: demo`, `web: node:22`, `db: postgres`, one tooling task). Completion runs `completion bash`. Both stdout streams are byte-identical between binaries; startup `--version` prints different version stamps and is not required to match.

| Metric | Reference | Native | Native / Reference |
| --- | ---: | ---: | ---: |
| Installed bytes | 283,814,416 | 3,661,455 | 1.29% |
| gzip-9 download bytes | 157,213,516 | 1,619,415 | 1.03% |
| zstd-19 download bytes | 134,485,821 | 1,287,964 | 0.96% |

| Workload | Page cache | Binary | Wall p50 / p95 ms | Peak RSS p50 / p95 KiB |
| --- | --- | --- | ---: | ---: |
| startup-cold | cold target | reference | 9.82 / 18.98 | 29344 / 29384 |
| startup-cold | cold target | candidate | 3.39 / 9.78 | 3632 / 3804 |
| startup-warm | warm target | reference | 7.95 / 11.23 | 29344 / 29564 |
| startup-warm | warm target | candidate | 1.04 / 1.49 | 3632 / 3756 |
| completion | warm target | reference | 8.00 / 8.61 | 30348 / 30536 |
| completion | warm target | candidate | 1.07 / 1.36 | 3616 / 3820 |
| config-read | warm target | reference | 179.61 / 216.43 | 171288 / 173652 |
| config-read | warm target | candidate | 1.37 / 1.74 | 4956 / 5108 |

Machine-readable measurements: `native/acceptance/performance-baseline.json` (includes min/max/mean and exact page-cache policy text).
