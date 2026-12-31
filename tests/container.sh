#!/bin/sh
set -eu

image=${1:-reclaim:test}

check_container() (
    id=$(docker run --detach --network none "$@" "$image")
    trap 'docker rm --force --volumes "$id" >/dev/null' EXIT

    for attempt in 1 2 3 4 5 6 7 8 9 10; do
        if docker exec "$id" wget -q -T 3 -O /dev/null http://127.0.0.1:7575/healthz 2>/dev/null; then
            docker exec "$id" wget -q -T 3 -O /dev/null http://127.0.0.1:7575/app.js
            exit 0
        fi
        sleep 1
    done

    docker logs "$id"
    exit 1
)

check_container
# Approximate ownership of the Unraid appdata mount with a disposable tmpfs.
check_container --user 99:100 --security-opt no-new-privileges:true \
    --tmpfs /data:rw,mode=0700,uid=99,gid=100
