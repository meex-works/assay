#!/usr/bin/env python3
"""Rebuild a working assay database from a copy made by scripts/backup.py.

    python3 scripts/restore.py <assay-backup.db> <new assay.db> [--cache-mb 1024]

It creates every table from the schema saved inside the copy (keys, generated columns and WITHOUT ROWID included, so
tables left out of the copy, like trades, come back empty), puts each table's rows back with their original rowids,
builds the indexes last, keeps the copy's manifest as a table `_backup`, then checks the result (quick_check + row
counts against the manifest). The new file must not exist yet. To put it in service: stop assay-api and assay-silent, move the old data/assay.db (and its -wal and
-shm) aside, move the new file to data/assay.db, start assay-silent, wait for "resumed", start assay-api.
A big cache keeps the key indexes in memory while the rows go in; give it about a quarter of the machine's RAM.
"""
import argparse, json, os, sqlite3, sys, time


def main():
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("backup")
    ap.add_argument("out")
    ap.add_argument("--cache-mb", type=int, default=1024)
    a = ap.parse_args()
    if os.path.exists(a.out):
        sys.exit(f"restore: {a.out} already exists; refusing to touch it")
    t0 = time.time()
    db = sqlite3.connect(a.out, isolation_level=None, uri=True)   # uri=True: the read-only attach below is a URI
    db.execute(f"PRAGMA cache_size = -{a.cache_mb * 1024}")
    db.execute("PRAGMA journal_mode = OFF")
    db.execute("PRAGMA synchronous = OFF")
    db.execute("ATTACH DATABASE ? AS b", (f"file:{os.path.abspath(a.backup)}?mode=ro",))
    manifest = {k: json.loads(v) for k, v in db.execute("SELECT key, value FROM b._backup")}
    schema = db.execute("SELECT type, name, tbl_name, sql FROM b._backup_schema ORDER BY rowid").fetchall()
    copied = set(r[0] for r in db.execute("SELECT name FROM b.sqlite_master WHERE type = 'table'"))

    db.execute("BEGIN")
    for ty, name, _, sql in schema:
        if ty == "table":
            db.execute(sql)
    for ty, name, _, sql in schema:
        if ty != "table" or name not in copied:
            continue
        cols = [r[1] for r in db.execute(f'PRAGMA b.table_xinfo("{name}")') if r[6] == 0]
        names = ", ".join(f'"{c}"' for c in cols)
        if "WITHOUT ROWID" in (sql or "").upper():
            db.execute(f'INSERT INTO main."{name}" ({names}) SELECT {names} FROM b."{name}"')
        else:
            db.execute(f'INSERT INTO main."{name}" (rowid, {names}) SELECT rowid, {names} FROM b."{name}" ORDER BY rowid')
        print(f"  {name}: {db.execute(f'SELECT COUNT(*) FROM main.{chr(34)}{name}{chr(34)}').fetchone()[0]} rows ({time.time() - t0:.0f}s)", flush=True)
    for ty, name, _, sql in schema:
        if ty in ("index", "view", "trigger") and sql:
            db.execute(sql)
    # the copy's manifest comes along (assay ignores the table): it says when the data was taken (scripts/scorecard.ts)
    db.execute("CREATE TABLE _backup AS SELECT * FROM b._backup")
    db.execute("COMMIT")
    db.execute("DETACH DATABASE b")
    db.execute("PRAGMA journal_mode = WAL")   # how assay runs it

    qc = db.execute("PRAGMA quick_check").fetchone()[0]
    want = manifest.get("tables", {})
    got = {t: db.execute(f'SELECT COUNT(*) FROM "{t}"').fetchone()[0] for t in want}
    db.close()
    bad = {t: (want[t], got[t]) for t in want if want[t] != got[t]}
    taken = time.strftime("%Y-%m-%d %H:%M:%S UTC", time.gmtime(manifest["taken_ms"] / 1000))
    print(json.dumps({"restored": a.out, "taken": taken, "quick_check": qc, "tables": got, "mismatch": bad, "seconds": round(time.time() - t0, 1)}))
    if qc != "ok" or bad:
        sys.exit(1)


if __name__ == "__main__":
    main()
