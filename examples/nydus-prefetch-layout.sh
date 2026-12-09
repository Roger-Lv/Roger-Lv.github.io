#!/bin/sh
# Run on Linux with nydus-image v2.4.6, jq, and standard shell tools.
set -eu
image=${NYDUS_IMAGE:-nydus-image}
root=$(mktemp -d)
trap 'rm -rf "$root"' EXIT
cd "$root"
mkdir lower upper
for spec in 'lower/cold-base C' 'lower/hot-base A' 'upper/cold-extra D' 'upper/hot-extra B'; do
    set -- $spec
    head -c 8192 /dev/zero | tr '\000' "$2" >"$1"
done
printf '%s\n' '{"version":"v1","files":[{"path":"/hot-base"},{"path":"/hot-extra"}]}' >hints.json
"$image" --version

# Extract the backend object ID, compressed offset, and compressed length of one chunk.
layout() {
    "$image" inspect "$1" -D blobs -R "stat $2" >stat.txt
    awk '/^[[:space:]]*compressed size:/ {size=$3+0}
         /^[[:space:]]*compressed offset:/ {offset=$3+0}
         /^[[:space:]]*blob id:/ {id=$3; count++}
         END {if (count!=1 || length(id)!=64 || !size) exit 1; print id, offset, size}' stat.txt
}
table() {
    "$image" inspect "$1" -D blobs -R blobs >table.txt
    sed -n '/^\[{/p' table.txt | jq -er 'map(.blob_id) | .[]'
}
unpack_and_compare() {
    "$image" unpack -D blobs "$1" --output files.tar
    mkdir decoded
    tar -xf files.tar -C decoded
    for file in ../lower/* ../upper/*; do cmp "$file" "decoded/${file##*/}"; done
    rm -r decoded files.tar
}
for batch in 4096 0; do
    mkdir -p "$root/$batch/blobs"
    cd "$root/$batch"
    "$image" create --fs-version 6 --chunk-size 0x100000 --batch-size "$batch" \
        --compressor lz4_block -D blobs -B base.boot ../lower
    "$image" create --fs-version 6 --chunk-size 0x100000 --batch-size "$batch" \
        --compressor lz4_block -D blobs -B before.boot --parent-bootstrap base.boot ../upper
    unpack_and_compare before.boot
    "$image" optimize -B before.boot -p ../hints.json -D blobs --output-blob-dir blobs -O after.boot
    if [ "$batch" = 0 ]; then
        if "$image" inspect after.boot -D blobs -R blobs >diagnostic.log 2>&1; then
            echo 'Unexpected: default batch configuration passed on this version' >&2
            exit 1
        fi
        grep -F 'idx 2 invalid fields, ci_d_size 30, chunk_count 2' diagnostic.log
        echo 'batch=0: optimizer exited successfully, bootstrap validation failed'
        continue
    fi

    table before.boot >old.ids
    table after.boot >new.ids
    test "$(wc -l <old.ids)" -eq 2
    test "$(wc -l <new.ids)" -eq 3
    head -2 new.ids >retained.ids
    cmp old.ids retained.ids
    prefetch=$(tail -1 new.ids)
    for file in hot-base hot-extra cold-base cold-extra; do
        layout before.boot "$file" >"$file.before"
        layout after.boot "$file" >"$file.after"
        read -r before offset size <"$file.before"
        read -r after new_offset new_size <"$file.after"
        printf '%s: %s@%s +%s -> %s@%s +%s\n' "$file" "$before" "$offset" "$size" "$after" "$new_offset" "$new_size"
        case "$file" in
            hot-*)
                test "$before" != "$prefetch"
                test "$after" = "$prefetch"
                test "$size" = "$new_size"
                dd if="blobs/$before" of=before.bytes bs=1 skip="$offset" count="$size" 2>/dev/null
                dd if="blobs/$after" of=after.bytes bs=1 skip="$new_offset" count="$new_size" 2>/dev/null
                cmp before.bytes after.bytes
                ;;
            cold-*) cmp "$file.before" "$file.after" ;;
        esac
    done
    test "$(cut -d' ' -f1 hot-base.before)" != "$(cut -d' ' -f1 hot-extra.before)"
    test "$(cut -d' ' -f2 hot-base.after)" -eq 0
    test "$(cut -d' ' -f2 hot-extra.after)" -eq "$(cut -d' ' -f3 hot-base.after)"
    unpack_and_compare after.boot
    echo 'batch=4096: retained both original blobs, copied both hot chunks byte for byte, all four files verified'
done
