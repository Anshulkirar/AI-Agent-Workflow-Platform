#!/usr/bin/env bash
# Makes the mounted backup folder private to the unprivileged user, then drops root.
set -e
chown postgres:postgres /backups
chmod 700 /backups
exec gosu postgres bash /scripts/backup.sh "$@"
