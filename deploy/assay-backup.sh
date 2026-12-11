#!/usr/bin/env bash
# Nightly backup: copy assay's database without its trades (scripts/backup.py), send the copy to a restic repository,
# keep it tidy on Sundays, and tell an alerts hub how it went. Run by deploy/assay-backup.service + .timer.
#
# Settings (an env file, see deploy/assay-backup.env.example):
#   RESTIC_REPOSITORY, RESTIC_PASSWORD_FILE    and the backend's own variables, e.g. for Google Cloud Storage
#                                             GOOGLE_PROJECT_ID + GOOGLE_APPLICATION_CREDENTIALS
#   ASSAY_BACKUP_DIR                          where the local copy lives (default ~/assay-backup; keep it OFF the disk
#                                             assay.db is on: the last good copy doubles as the fastest restore)
#   ALERTS_URL, ALERTS_INGEST_TOKEN           optional: report to an alerts hub (backup/assay)
#   ASSAY_BACKUP_PAUSE_MS                     optional: pause between 5,000-row chunks (default 15)
set -euo pipefail
cd "$(dirname "$0")/.."
DIR="${ASSAY_BACKUP_DIR:-$HOME/assay-backup}"
mkdir -p "$DIR"
exec 9>"$DIR/.lock"
flock -n 9 || { echo "another backup is running"; exit 0; }

STEP="start"; T0=$(date +%s)
report() {   # state, message, extra json
  [ -n "${ALERTS_URL:-}" ] && [ -n "${ALERTS_INGEST_TOKEN:-}" ] || return 0
  local body
  body=$(python3 -c 'import json,sys; d={"source":"backup","check":"assay","state":sys.argv[1],"message":sys.argv[2][:400]}; d.update(json.loads(sys.argv[3])); print(json.dumps(d))' "$1" "$2" "$3")
  curl -fsS -m 20 -X POST "$ALERTS_URL/v1/report" -H "authorization: Bearer $ALERTS_INGEST_TOKEN" \
    -H 'content-type: application/json' --data-binary "$body" >/dev/null || echo "alerts hub didn't take the report"
}
trap 'report failed "assay backup failed at: $STEP (see journalctl -u assay-backup)" "{\"confirm\":2}"' ERR

STEP="copy"
MANIFEST=$(python3 scripts/backup.py --out "$DIR/assay-backup.db" --pause-ms "${ASSAY_BACKUP_PAUSE_MS:-15}" | tail -n 1)
echo "copy: $MANIFEST"

STEP="restic backup"
SUMMARY=$(restic backup --quiet --json --host "$(hostname)" --tag assay "$DIR/assay-backup.db" "$DIR/assay-backup.db.json" | tail -n 1)
echo "restic: $SUMMARY"

if [ "$(date -u +%u)" = "7" ]; then
  STEP="restic forget/prune"
  restic forget --quiet --host "$(hostname)" --tag assay --keep-daily 14 --keep-weekly 8 --keep-monthly 24 --prune
  STEP="restic check"
  restic check --quiet --read-data-subset=5%
fi

STEP="report"
MSG=$(python3 - "$MANIFEST" "$SUMMARY" "$(( $(date +%s) - T0 ))" <<'PY'
import json, sys
m, s, secs = json.loads(sys.argv[1]), json.loads(sys.argv[2]), int(sys.argv[3])
t = m["tables"]
size = lambda n: f"{n / 1e9:.2f} GB" if n >= 1e9 else f"{n / 1e6:.1f} MB"
print(f"snapshot {s.get('snapshot_id', '?')[:8]}: {size(m['bytes'])} copy, {size(s.get('data_added', 0))} new to the repo; "
      f"{t.get('launches', 0):,} launches, {t.get('checks', 0):,} checks, {t.get('early_buyers', 0):,} early buyers; read {m['read_s']:.0f}s, all {secs}s")
PY
)
echo "$MSG"
report ok "$MSG" '{"expect_every":86400}'
