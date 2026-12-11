#!/bin/sh
# Uploads a built dataset (scripts/dataset.ts --out <dir>) to the R2 bucket behind https://assayoffice.xyz/data/.
#   sh scripts/publish-data.sh <dir>
# The monthly files go first and manifest.json last, so the Data page never lists a file that isn't there yet.
# Uses the Cloudflare login wrangler already has (web/wrangler.toml's account); set XDG_CONFIG_HOME if yours lives elsewhere.
set -eu
dir="$(cd "${1:?usage: sh scripts/publish-data.sh <dir>}" && pwd)"
bucket=assay-data
# only a finished build: its checksums must match its files (scripts/dataset.ts writes SHA256SUMS last)
(cd "$dir" && shasum -a 256 -c SHA256SUMS >/dev/null) || { echo "$dir: SHA256SUMS doesn't match its files; not publishing" >&2; exit 1; }
cd "$(dirname "$0")/../web"
put() { npx wrangler r2 object put "$bucket/$1" --file "$dir/$1" --content-type "$2" --remote; }
for f in "$dir"/assay-*.csv.gz; do put "$(basename "$f")" application/gzip; done
put README.md "text/markdown; charset=utf-8"
put SHA256SUMS "text/plain; charset=utf-8"
put manifest.json "application/json"
echo "published $(ls "$dir" | wc -l | tr -d ' ') files to r2://$bucket"
