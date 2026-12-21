export LC_ALL=C
export PATH=/usr/bin:/bin

[ "$(uname -s 2>/dev/null)" = Linux ] || exit 42
printf '%s\n' MILIERX_MONITOR_V1 @system
release=/etc/os-release
[ -r "$release" ] || release=/usr/lib/os-release
name=$(sed -n 's/^PRETTY_NAME=//p' "$release" 2>/dev/null | head -n 1)
[ -n "$name" ] || name=$(uname -sr)
printf '%s\n' "$name"
zone=$(readlink /etc/localtime 2>/dev/null)
case "$zone" in
    */zoneinfo/*) zone=${zone#*/zoneinfo/} ;;
    *) zone= ;;
esac
printf '%s%s\n' "$(date '+%Z %z')" "${zone:+ $zone}"

printf '\n%s\n' @uptime
cat /proc/uptime || exit 43
printf '\n%s\n' @cpu
sed -n '/^cpu[0-9 ]/p' /proc/stat || exit 43
printf '\n%s\n' @memory
cat /proc/meminfo || exit 43
printf '\n%s\n' @network
cat /proc/net/dev 2>/dev/null

printf '\n%s\n' @disk
for stat in /sys/block/*/stat; do
    [ -r "$stat" ] || continue
    device_dir=${stat%/stat}
    device=${device_dir##*/}
    case "$device" in loop*|ram*|zram*) continue ;; esac
    # Skip stacked devices to avoid counting their underlying I/O twice.
    set -- "$device_dir"/slaves/*
    [ -e "$1" ] && continue
    if read -r counters < "$stat"; then
        printf '%s %s\n' "$device" "$counters"
    fi
done

printf '\n%s\n' @filesystems
if ! df -l -k -P -T 2>/dev/null; then
    printf '\n%s\n' @filesystems-plain
    df -l -k -P 2>/dev/null || df -k -P / 2>/dev/null
fi
printf '\n%s\n' @end
