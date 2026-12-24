#!/usr/bin/env bash
# Restores every database of one backup into a throwaway PostgreSQL and counts the rows.
# Run on the Docker host from the repository root:
#   BACKUP_ENCRYPTION_KEY=... docker/backup/restore-test.sh [timestamp] [backup-folder]
set -euo pipefail
export MSYS_NO_PATHCONV=1 # Git Bash on Windows: do not rewrite container paths.
: "${BACKUP_ENCRYPTION_KEY:?set BACKUP_ENCRYPTION_KEY}"
export BACKUP_ENCRYPTION_KEY
folder=${2:-${BACKUP_DIR:-./backups}}
folder=$(cd "$folder" && { pwd -W 2>/dev/null || pwd; })
repo=$(pwd -W 2>/dev/null || pwd)
name=agentflow-restore-test-$$
trap 'docker rm -f -v "$name" >/dev/null 2>&1 || true' EXIT

# No network at all: the restored copy cannot reach, or be reached by, anything.
docker run -d --name "$name" --network none \
  -e POSTGRES_PASSWORD=restore-test -e BACKUP_ENCRYPTION_KEY \
  -e AUTH_DB_PASSWORD=x -e WORKFLOW_DB_PASSWORD=x -e AGENT_DB_PASSWORD=x \
  -e EXECUTION_DB_PASSWORD=x -e TOOLS_DB_PASSWORD=x -e KNOWLEDGE_DB_PASSWORD=x \
  -v "$repo/docker/postgres/init:/docker-entrypoint-initdb.d:ro" \
  -v "$repo/docker/backup:/scripts:ro" \
  -v "$folder:/backups:ro" \
  pgvector/pgvector:pg17 >/dev/null

# TCP only answers once the init scripts have finished.
for _ in $(seq 60); do docker exec "$name" pg_isready -q -h 127.0.0.1 && break; sleep 2; done
docker exec "$name" pg_isready -q -h 127.0.0.1

stamp=${1:-$(docker exec "$name" sh -c 'ls -1d /backups/20??????T??????Z | sort | tail -1 | xargs basename')}
echo "Restoring backup $stamp"
failed=0
for db in auth workflow agent execution tools knowledge; do
  db=agentflow_$db
  if docker exec "$name" bash -c "set -o pipefail; bash /scripts/decrypt.sh '$stamp' $db | pg_restore -U postgres --exit-on-error --dbname=$db"; then
    docker exec "$name" psql -U postgres -d "$db" -tAc "
      SELECT '$db OK: ' || count(*) || ' tables, ' || coalesce(sum((xpath('/row/c/text()',
        query_to_xml(format('SELECT count(*) AS c FROM %I.%I', schemaname, tablename), false, true, '')))[1]::text::bigint), 0) || ' rows'
      FROM pg_tables WHERE schemaname NOT IN ('pg_catalog', 'information_schema')"
  else
    echo "$db FAILED"
    failed=1
  fi
done
exit $failed
