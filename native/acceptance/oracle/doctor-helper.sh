#!/usr/bin/env bash
# Compare how `lando doctor --fix` offers and installs the helper for ports 80 and 443.
# usage: doctor-helper.sh ENGINE_HOME REFERENCE NATIVE
# ENGINE_HOME is an idle engine that `new-engine.sh NAME` made. Everything, the engine
# included, runs in a user, mount and network namespace with its own /etc and root, where
# sudo and systemctl are stand-ins. Nothing on the host needs or gets root.
set -euo pipefail
engine=$(realpath -- "${1:?engine home}") reference=$(realpath -- "${2:?reference}") native=$(realpath -- "${3:?native}")
[[ ${engine%/*} = "$HOME/.local/opt/bl/e" && ! -e $engine/.local/share/lando/runtime/run/podman.sock ]] || {
    echo 'Pass an idle engine home made by new-engine.sh.' >&2; exit 2; }
export NAME IN_U IN_G SU SC SG GC START=$engine
NAME=$(id -un) IN_U=$(id -u) IN_G=$(id -g)
IFS=: read -r _ SU SC < <(grep "^$NAME:" /etc/subuid)
IFS=: read -r _ SG GC < <(grep "^$NAME:" /etc/subgid)
# The last subordinate ID becomes root in the namespace; Podman gets the others.
SC=$((SC - 1)) GC=$((GC - 1))
coproc NS { exec unshare --mount --net --user sh -c 'echo ready; exec sleep infinity'; }
pid=$NS_PID
trap 'kill "$pid" 2>/dev/null' EXIT
read -r _ <&"${NS[0]}"
newuidmap "$pid" 0 $((SU + SC)) 1 "$IN_U" "$IN_U" 1 "$SU" "$SU" "$SC"
newgidmap "$pid" 0 $((SG + GC)) 1 "$IN_G" "$IN_G" 1 "$SG" "$SG" "$GC"
nsenter --target "$pid" --user --mount --net --setuid 0 --setgid 0 bash -c '
set -e
mount --make-rprivate /
r=/mnt; mount -t tmpfs -o mode=755 tmpfs $r; cd $r
mkdir -p usr etc/systemd/system etc/polkit-1/rules.d proc sys dev var/lib var/tmp mnt old ".$HOME" run/user/$IN_U run/systemd run/dbus run/lock
mkdir -m 1777 tmp; chmod 1777 var/tmp
for link in bin sbin lib lib64; do [ ! -L /$link ] || ln -s "$(readlink /$link)" $link; done
for tree in usr proc sys dev "$HOME" run/user/$IN_U run/systemd run/dbus; do tree=${tree#/}; [ ! -d /$tree ] || mount --rbind /$tree $tree; done
for file in passwd group nsswitch.conf ld.so.cache ld.so.conf ssl machine-id localtime os-release login.defs; do
    [ ! -e /etc/$file ] || cp -rL --no-preserve=ownership /etc/$file etc/ 2>/dev/null || true
done
# This group has no ID in the namespace, so the install could not give it the polkit rule.
sed -i "/^polkitd:/d" etc/group; printf "passwd: files\ngroup: files\nhosts: files dns\n" >etc/nsswitch.conf
printf "nameserver 192.0.2.1\n" >etc/resolv.conf; printf "127.0.0.1 localhost\n" >etc/hosts
echo "$NAME:$SU:$SC" >etc/subuid; echo "$NAME:$SG:$GC" >etc/subgid
for f in newuidmap newgidmap; do cp /usr/bin/$f mnt/$f; chmod 4755 mnt/$f; mount --bind mnt/$f usr/bin/$f; done
cp /usr/bin/setpriv mnt/become; chmod 4755 mnt/become
python3 -B "$1" stand-ins mnt; mount --bind mnt/systemctl usr/bin/systemctl; mount --bind mnt/sudo usr/bin/sudo
pivot_root . old; cd /; umount -l /old
ip link set lo up; ip link add ext0 type dummy; ip addr add 192.0.2.2/24 dev ext0
ip link set ext0 up; ip route add default via 192.0.2.1
cd "$START"
exec setpriv --reuid=$IN_U --regid=$IN_G --clear-groups --inh-caps=-all python3 -B "$@"
' sh "$(dirname -- "$(realpath -- "$0")")/doctor-helper.py" "$engine" "$reference" "$native"
