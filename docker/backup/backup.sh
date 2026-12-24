#!/usr/bin/env bash
# Daily encrypted pg_dump of every AgentFlow database. See BACKUPS.md.
#   backup.sh loop   (container default) run once a day at BACKUP_HOUR_UTC
#   backup.sh once   run now
#   backup.sh check  healthcheck: the last run worked and is recent enough
set -uo pipefail
umask 077

DATABASES="agentflow_auth agentflow_workflow agentflow_agent agentflow_execution agentflow_tools agentflow_knowledge"
DIR=${BACKUP_DIR:-/backups}
LOG=$DIR/backup.log
export GNUPGHOME=/tmp/gnupg
mkdir -p "$GNUPGHOME"

record() { # status, message
  printf '%s %s %s\n' "$(date -u +%FT%TZ)" "$1" "$2" | tee -a "$LOG"
}

dump_all() {
  local stamp work db
  stamp=$(date -u +%Y%m%dT%H%M%SZ)
  work=$DIR/.partial-$stamp
  mkdir -p "$work" || return 1
  for db in $DATABASES; do
    # A consistent snapshot that does not block reads or writes. If a migration holds a lock,
    # give up after a minute instead of queueing in front of application queries.
    if ! nice -n 19 pg_dump --format=custom --lock-wait-timeout=60000 --dbname="$db" |
      gpg --batch --quiet --pinentry-mode loopback --passphrase-fd 3 --symmetric --cipher-algo AES256 \
        --compress-algo none --output "$work/$db.dump.gpg" 3<<<"$BACKUP_ENCRYPTION_KEY"; then
      record FAILURE "$stamp $db"
      rm -rf "$work"
      return 1
    fi
  done
  (cd "$work" && sha256sum -- *.gpg > SHA256SUMS) && mv "$work" "$DIR/$stamp" || { record FAILURE "$stamp finalize"; return 1; }
  record SUCCESS "$stamp $(du -sh "$DIR/$stamp" | cut -f1)"
}

# Keeps the newest backup of each of the last N days, weeks and months. Runs only after a success.
prune() {
  local path name day week month keep days=" " weeks=" " months=" "
  local nd=0 nw=0 nm=0
  for path in $(ls -1d "$DIR"/20??????T??????Z 2>/dev/null | sort -r); do
    name=${path##*/}
    day=${name:0:8}
    week=$(date -u -d "$day" +%G%V)
    month=${day:0:6}
    keep=
    if [[ $days != *" $day "* ]] && ((nd < ${BACKUP_KEEP_DAILY:-7})); then keep=1 nd=$((nd + 1)); fi
    if [[ $weeks != *" $week "* ]] && ((nw < ${BACKUP_KEEP_WEEKLY:-4})); then keep=1 nw=$((nw + 1)); fi
    if [[ $months != *" $month "* ]] && ((nm < ${BACKUP_KEEP_MONTHLY:-6})); then keep=1 nm=$((nm + 1)); fi
    days+="$day " weeks+="$week " months+="$month "
    [[ $keep ]] || { rm -rf "$path" && record PRUNED "$name"; }
  done
}

run() {
  rm -rf "$DIR"/.partial-*
  if dump_all; then
    rm -f "$DIR/last-failure"
    touch "$DIR/last-success"
    prune
  else
    touch "$DIR/last-failure"
    return 1
  fi
}

check() {
  [[ ! -e $DIR/last-failure && -n $(find "$DIR/last-success" -mmin -1560 2>/dev/null) ]]
}

[[ ${#BACKUP_ENCRYPTION_KEY} -ge 32 ]] || { echo "BACKUP_ENCRYPTION_KEY must be at least 32 characters" >&2; exit 1; }

case ${1:-loop} in
  once) run ;;
  check) check ;;
  loop)
    while true; do
      # Run today's backup once the hour has passed, or immediately if there has never been one.
      today=$(date -u +%Y%m%d)
      if [[ ! -e $DIR/last-success ]] ||
        { ((10#$(date -u +%H) >= ${BACKUP_HOUR_UTC:-2})) && ! ls -d "$DIR/$today"T* >/dev/null 2>&1; }; then
        run || sleep 3600
      fi
      sleep 60
    done
    ;;
  *) echo "usage: backup.sh [loop|once|check]" >&2; exit 2 ;;
esac
