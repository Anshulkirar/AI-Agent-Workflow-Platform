#!/usr/bin/env bash
# Writes one decrypted dump to stdout:  decrypt.sh <backup-timestamp> <database>
# Needs BACKUP_ENCRYPTION_KEY. Refuses a file whose checksum does not match.
set -euo pipefail
dir=${BACKUP_DIR:-/backups}/$1
(cd "$dir" && grep " $2.dump.gpg\$" SHA256SUMS | sha256sum --check --quiet -) >&2
export GNUPGHOME=/tmp/gnupg
mkdir -p -m 700 "$GNUPGHOME"
gpg --batch --quiet --pinentry-mode loopback --passphrase-fd 3 --decrypt "$dir/$2.dump.gpg" 3<<<"$BACKUP_ENCRYPTION_KEY"
