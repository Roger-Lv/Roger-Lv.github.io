#!/bin/sh
# Run on Linux with JuiceFS CE 1.2.3, FUSE, jq and permission to mount.
set -eu
root=$(mktemp -d)
mnt=$root/mnt
mkdir -p "$mnt" "$root/objects" "$root/cache"
meta="sqlite3://$root/meta.db"
name=jfsoverwrite
objects="$root/objects/$name/chunks"
mount_pid=
cleanup() {
    if mountpoint -q "$mnt"; then umount "$mnt" || return; fi
    if [ -n "$mount_pid" ]; then wait "$mount_pid" || true; fi
    rm -rf "$root"
}
trap cleanup EXIT
mount_client() {
    juicefs mount --no-usage-report --no-bgjob --no-syslog --cache-size 0 \
        --cache-dir "$root/cache" "$meta" "$mnt" >"$root/mount.log" 2>&1 &
    mount_pid=$!
    i=0
    until mountpoint -q "$mnt"; do
        i=$((i + 1))
        if ! kill -0 "$mount_pid" 2>/dev/null || [ "$i" -gt 100 ]; then
            cat "$root/mount.log" >&2
            kill "$mount_pid" 2>/dev/null || true
            exit 1
        fi
        sleep 0.1
    done
}
unmount_client() {
    umount "$mnt"
    wait "$mount_pid"
    mount_pid=
}
layout() {
    juicefs dump "$meta" "$root/$1.json"
    jq -Mc '.FSTree.entries["sample.bin"] |
      {length:.attr.length, slices:[.chunks[].slices[] |
      {id, start:(.pos // 0), size:.len}]}' "$root/$1.json"
}

juicefs version
juicefs format --storage file --bucket "$root/objects" --block-size 4096 \
    --compress none "$meta" "$name"
mount_client
dd if=/dev/zero of="$root/expected" bs=8192 count=1 2>/dev/null
cat "$root/expected" > "$mnt/sample.bin"
layout before
old_object=$(find "$objects" -type f -name '*_0_8192')
test -f "$old_object"
old_hash=$(sha256sum "$old_object" | cut -d' ' -f1)

printf XYZ | dd of="$mnt/sample.bin" bs=3 seek=1365 count=1 conv=notrunc 2>/dev/null
printf XYZ | dd of="$root/expected" bs=3 seek=1365 count=1 conv=notrunc 2>/dev/null
layout after
jq -e '.FSTree.entries["sample.bin"] | .attr.length == 8192 and
    ([.chunks[].slices[] | [(.pos // 0), .len]] == [[0,8192]])' "$root/before.json" >/dev/null
jq -e '.FSTree.entries["sample.bin"] | .attr.length == 8192 and
    ([.chunks[].slices[] | [(.pos // 0), .len]] == [[0,8192],[4095,3]])' "$root/after.json" >/dev/null
test "$old_hash" = "$(sha256sum "$old_object" | cut -d' ' -f1)"
new_object=$(find "$objects" -type f -name '*_0_3')
test -f "$new_object"
printf XYZ > "$root/patch"
cmp "$root/patch" "$new_object"

unmount_client
mount_client
cmp "$root/expected" "$mnt/sample.bin"
printf 'original object SHA-256: %s\n' "$old_hash"
printf 'reopened file SHA-256: '
sha256sum "$mnt/sample.bin" | cut -d' ' -f1
printf 'bytes at offsets 4093..4099: '
od -An -tx1 -j4093 -N7 "$mnt/sample.bin"
unmount_client
printf 'PASS\n'
