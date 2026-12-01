#!/bin/bash
set -euo pipefail
umask 077
directory=/var/backups/mewa/daily
install -d -m 0700 "$directory"
backup="$directory/mewa-$(date -u +%Y%m%dT%H%M%SZ).dump"
trap 'rm -f "$backup.partial"' EXIT
runuser -u postgres -- /usr/pgsql-17/bin/pg_dump -p 55432 -d mewa --format=custom --no-owner --no-acl > "$backup.partial"
test -s "$backup.partial"
mv "$backup.partial" "$backup"
# Retain only this application's dated daily dumps; never touch other backups.
find "$directory" -maxdepth 1 -type f -name 'mewa-*.dump' -mtime +7 -delete
