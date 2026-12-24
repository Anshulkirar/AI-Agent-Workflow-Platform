# Database backups and restore

## What is backed up

One PostgreSQL server holds six application databases. The `*_test` databases are not backed up.

| Database              | Holds                                              |
|-----------------------|----------------------------------------------------|
| `agentflow_auth`      | users, sessions, organizations, billing            |
| `agentflow_workflow`  | workflows                                          |
| `agentflow_agent`     | agents                                             |
| `agentflow_execution` | runs and their history                             |
| `agentflow_tools`     | tools and encrypted credentials                    |
| `agentflow_knowledge` | knowledge sources, chunks and embeddings (pgvector)|

**Not covered, back these up too:**

- Uploaded knowledge files (the `knowledge-data` volume).
- `.env`, above all `TOTP_ENCRYPTION_KEY`, `TOOL_CREDENTIALS_KEY` and `BACKUP_ENCRYPTION_KEY`.
  Without the first two, restored 2FA secrets and tool credentials cannot be read.

## How it works

The `backup` service (in `docker-compose.prod.yml`) runs `pg_dump` for each database every day at
`BACKUP_HOUR_UTC` (default 02:00), and at once when no backup exists yet. Each run is one folder:

```
backups/20260101T020000Z/agentflow_auth.dump.gpg ... SHA256SUMS
```

Set in `.env`: `BACKUP_DB_PASSWORD`, `BACKUP_ENCRYPTION_KEY` (32+ characters) and optionally
`BACKUP_DIR` (default `./backups`; a separate disk is better).

Each database is consistent on its own. The six are dumped one after another, so they are not from
exactly the same instant.

**Load:** dumps take a snapshot and do not block reads or writes. They do delay schema migrations,
so do not deploy during the backup hour. The job is limited to half a CPU and 512 MB and dumps one
database at a time; PostgreSQL still does the reading, so keep the hour off-peak.

## Retention

| Kept                   | Setting               | Default |
|------------------------|-----------------------|---------|
| newest of each day     | `BACKUP_KEEP_DAILY`   | 7       |
| newest of each week    | `BACKUP_KEEP_WEEKLY`  | 4       |
| newest of each month   | `BACKUP_KEEP_MONTHLY` | 6       |

Old folders are removed only after a successful run.

## Security

- Files are AES-256 encrypted before they reach disk; the folder is readable only by its owner.
- The job logs in as `agentflow_backup`, which can read data but not change it.
- Keep `BACKUP_ENCRYPTION_KEY` somewhere other than the server. Losing it loses every backup.
- **Copy the folder off the server.** A backup on the same machine does not survive losing that
  machine. For example, from cron with [rclone](https://rclone.org), to a bucket that has
  versioning or object lock, using a key that cannot delete:
  `rclone copy /srv/agentflow/backups remote:agentflow-backups --exclude ".partial-*"`

## Monitoring

```
docker compose ps backup                 # "unhealthy": last run failed, or none for 26 hours
docker compose exec backup cat /backups/backup.log    # one SUCCESS / FAILURE / PRUNED line per event
docker compose logs backup               # includes the pg_dump error
docker compose exec -u postgres backup bash /scripts/backup.sh once   # run now
```

Nothing sends an alert by itself. Point your monitoring at the container's health status.

## Test a restore (monthly, and after schema changes)

Restores the newest backup into a temporary PostgreSQL with no network, prints table and row
counts, then deletes it. The live database is not touched. The folder is private, so on Linux run
it with `sudo` (the same applies to the off-site copy job).

```
BACKUP_ENCRYPTION_KEY=... docker/backup/restore-test.sh            # newest
BACKUP_ENCRYPTION_KEY=... docker/backup/restore-test.sh 20260101T020000Z /path/to/backups
```

## Restore into production

This replaces the live data of one database. On a new server, first copy `.env` and the backup
folder across, then start only the database: `docker compose up -d --wait postgres`.

```
STAMP=20260101T020000Z   DB=agentflow_auth   OWNER=auth_service   # owner: <name>_service

# 1. Stop everything that uses the databases.
docker compose stop api auth workflow agent execution tools knowledge worker backup

# 2. Recreate the empty database.
docker compose exec -T postgres psql -U agentflow -d postgres -v ON_ERROR_STOP=1 \
  -c "DROP DATABASE IF EXISTS $DB WITH (FORCE)" \
  -c "CREATE DATABASE $DB OWNER $OWNER" \
  -c "REVOKE CONNECT ON DATABASE $DB FROM PUBLIC"

# 3. Decrypt and restore (stops at the first error).
docker compose run --rm --no-deps -T --entrypoint bash backup /scripts/decrypt.sh $STAMP $DB |
  docker compose exec -T postgres pg_restore -U agentflow -d $DB --exit-on-error

# 4. Start again. This also re-grants the backup role its access.
docker compose up -d
```

Use your `POSTGRES_USER` if it is not `agentflow`.

## Managed PostgreSQL

With a managed provider, turn on its daily snapshots and point-in-time recovery instead, with the
same retention. Restore tests still apply.
