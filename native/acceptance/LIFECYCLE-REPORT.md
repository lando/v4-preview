# Live lifecycle judge baseline (reference)

Reference: `~/projects/core4-worktrees/ts-oracle-main/core/dist/lando` (`4.0.0-dev+3d5eeee8d`), on disposable engine `/tmp/opencode/bl-eng-acceptance` created with `new-engine.sh acceptance`.

Command:

```sh
python3 native/acceptance/lifecycle.py \
  --binary ~/projects/core4-worktrees/ts-oracle-main/core/dist/lando \
  --home /tmp/opencode/bl-eng-acceptance \
  --recipes hugo,node-ts,lamp,django,wordpress \
  --out native/acceptance/lifecycle-baseline.json
```

Result: **green on all five apps**. Each app runs init, start, info, exec, logs, HTTP request, write retained data to an app-owned named volume, restart, rebuild, stop, start again with retained data, and destroy (`--yes --volumes`). After every step the driver checks engine inventory: app containers, networks and volumes change only as expected, and a decoy container/network/volume created before the run survives every step. Read-only steps keep the same resources; rebuild replaces running containers while keeping the named volumes and retained marker; stop keeps containers and volumes; start-again reuses the rebuilt containers and marker; destroy removes all app containers, the app network and app volumes. The judge removes its own test app directory after a green destroy.

Host page-cache watch limit note: the host user service `syncthing.service` held 302,167 of the 306,200 inotify watches (`/proc/sys/fs/inotify/max_user_watches`), so new inotify watches returned ENOSPC. That makes Podman's `aardvark-dns` panic (it unwraps a failed watch on `/etc/resolv.conf`) and Traefik fail its file watcher. The lifecycle runs stopped `syncthing.service` for the duration of the suite and restarted it on exit (verified active); the engine, reference binary and apps were not modified. No engine behavior was bypassed: default router, certificates, DNS, healthchecks and container runtime were used.

Total judge wall time: 328.62 s (all five apps). CLI wall time is the sum of measured CLI invocations; peak RSS is the per-process peak from `measure.c` (KiB). The HTTP step is a client request, not a CLI process.

| App | Services | HTTP route | Retained volume path | CLI steps | CLI wall s | Max CLI RSS KiB |
| --- | --- | --- | --- | ---: | ---: | ---: |
| acc-hugo | builder, web | `https://builder.acc-hugo.lndo.site:4444` -> 200 | `/root/.acceptance-retained` | 15 | 33.24 | 319996 |
| acc-node-ts | web | `https://acc-node-ts.lndo.site:4444` -> 200 | `/root/.acceptance-retained` | 15 | 29.30 | 312996 |
| acc-lamp | appserver, database | `https://acc-lamp.lndo.site:4444` -> 200 | `/var/www/.acceptance-retained` | 15 | 73.14 | 316080 |
| acc-django | cache, web, database, python-env | `https://acc-django.lndo.site:4444` -> 200 | `/root/.acceptance-retained` | 15 | 42.83 | 319236 |
| acc-wordpress | appserver, database | `https://acc-wordpress.lndo.site:4444` -> 200 | `/var/www/.acceptance-retained` | 15 | 108.32 | 306992 |

## Per-step CLI wall time (ms) and peak RSS (KiB)

### acc-hugo

| Step | Wall ms | Peak KiB | Inventory counts (containers/networks/volumes) |
| --- | ---: | ---: | --- |
| init | 300.8 | 193416 | 0/0/0 |
| start | 5497.1 | 267880 |  |
| info | 282.4 | 183436 | 2/1/2 |
| exec | 287.1 | 175140 | 2/1/2 |
| logs | 204.8 | 156536 | 2/1/2 |
| http | 46.6 |  | 2/1/2 |
| write-retained | 306.0 | 176044 | 2/1/2 |
| restart | 6196.8 | 289692 | 2/1/2 |
| after-restart-read | 404.7 | 173368 |  |
| rebuild | 7480.2 | 296824 | 2/1/2 |
| after-rebuild-read | 328.8 | 176048 |  |
| stop | 2352.3 | 175052 | 2/1/2 |
| start-again | 4264.8 | 319996 | 2/1/2 |
| after-start-again-read | 304.1 | 175648 |  |
| destroy | 4985.2 | 171572 | 0/0/0 |

### acc-node-ts

| Step | Wall ms | Peak KiB | Inventory counts (containers/networks/volumes) |
| --- | ---: | ---: | --- |
| init | 353.7 | 186240 | 0/0/0 |
| start | 5246.2 | 272436 |  |
| info | 266.1 | 180020 | 1/1/2 |
| exec | 315.7 | 172468 | 1/1/2 |
| logs | 195.3 | 151496 | 1/1/2 |
| http | 43.7 |  | 1/1/2 |
| write-retained | 312.9 | 174068 | 1/1/2 |
| restart | 5104.7 | 312996 | 1/1/2 |
| after-restart-read | 300.4 | 176432 |  |
| rebuild | 6285.1 | 287264 | 1/1/2 |
| after-rebuild-read | 280.2 | 173744 |  |
| stop | 1956.0 | 164220 | 1/1/2 |
| start-again | 3934.3 | 303044 | 1/1/2 |
| after-start-again-read | 291.1 | 173108 |  |
| destroy | 4415.4 | 169204 | 0/0/0 |

### acc-lamp

| Step | Wall ms | Peak KiB | Inventory counts (containers/networks/volumes) |
| --- | ---: | ---: | --- |
| init | 273.0 | 194000 | 0/0/0 |
| start | 14175.8 | 316080 |  |
| info | 252.0 | 190836 | 2/1/3 |
| exec | 279.7 | 178992 | 2/1/3 |
| logs | 1250.7 | 172528 | 2/1/3 |
| http | 47.5 |  | 2/1/3 |
| write-retained | 254.0 | 179036 | 2/1/3 |
| restart | 11848.7 | 300760 | 2/1/3 |
| after-restart-read | 288.8 | 179708 |  |
| rebuild | 17752.2 | 306132 | 2/1/3 |
| after-rebuild-read | 284.5 | 178288 |  |
| stop | 7995.4 | 175268 | 2/1/3 |
| start-again | 6562.6 | 284800 | 2/1/3 |
| after-start-again-read | 449.9 | 175204 |  |
| destroy | 11429.0 | 175108 | 0/0/0 |

### acc-django

| Step | Wall ms | Peak KiB | Inventory counts (containers/networks/volumes) |
| --- | ---: | ---: | --- |
| init | 259.1 | 198644 | 0/0/0 |
| start | 10998.2 | 317660 |  |
| info | 253.0 | 193972 | 4/1/7 |
| exec | 269.6 | 180272 | 4/1/7 |
| logs | 206.2 | 168048 | 4/1/7 |
| http | 51.1 |  | 4/1/7 |
| write-retained | 270.1 | 180864 | 4/1/7 |
| restart | 6138.8 | 286012 | 4/1/7 |
| after-restart-read | 298.8 | 182516 |  |
| rebuild | 11414.2 | 289308 | 4/1/7 |
| after-rebuild-read | 307.4 | 180668 |  |
| stop | 2090.1 | 176784 | 4/1/7 |
| start-again | 5518.7 | 319236 | 4/1/7 |
| after-start-again-read | 265.9 | 181808 |  |
| destroy | 4489.5 | 178376 | 0/0/0 |

### acc-wordpress

| Step | Wall ms | Peak KiB | Inventory counts (containers/networks/volumes) |
| --- | ---: | ---: | --- |
| init | 277.6 | 213080 | 0/0/0 |
| start | 51416.2 | 295476 |  |
| info | 245.2 | 193740 | 2/1/3 |
| exec | 279.1 | 183296 | 2/1/3 |
| logs | 1217.6 | 173216 | 2/1/3 |
| http | 46.3 |  | 2/1/3 |
| write-retained | 286.1 | 182828 | 2/1/3 |
| restart | 13380.8 | 279624 | 2/1/3 |
| after-restart-read | 370.1 | 180084 |  |
| rebuild | 16784.5 | 306992 | 2/1/3 |
| after-rebuild-read | 313.0 | 183088 |  |
| stop | 7984.1 | 175496 | 2/1/3 |
| start-again | 4577.3 | 289680 | 2/1/3 |
| after-start-again-read | 303.0 | 183348 |  |
| destroy | 10842.0 | 175796 | 0/0/0 |

