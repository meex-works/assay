#!/usr/bin/env python3
"""Copy assay's database without its trades: every other table, in short reads, while assay keeps running.

    python3 scripts/backup.py [--db data/assay.db] [--out ~/assay-backup/assay-backup.db] [--pause-ms 15]

Why not SQLite's own `.backup`: it copies the whole file, free pages and trades included (20 GB on a busy server, most
of it trades kept for only a few days). This copies the rest (launches, checks, early buyers, wallets, posts, the feed
record), which is what assay can't get back:
  - short reads, 5,000 rows each, never one long read. While a read is open SQLite can't checkpoint past it, so the
    write-ahead log grows inside assay's memory: on 12-10 a single 9.5-minute read over every table stalled assay's
    trade stream for ~5 minutes. Between chunks nothing is held, so assay checkpoints as usual;
  - so the copy isn't one moment. Instead the tables that point at a launch (timeline, posts, checks, early buyers)
    are copied BEFORE launches and wallets, and each table stops at the rowid it had when its copy began: every
    copied row's launch is in the copy (a launch can be there without its check, as for any coin judged later);
  - rows in rowid order into plain tables (no keys, no indexes): the reads and writes are sequential, and a copy made
    tomorrow shares almost every page with today's, so a deduplicating backup tool (restic) uploads only what changed;
  - a pause after every chunk, because on a cloud volume the disk is the bottleneck and IO priority does nothing there;
  - the original schema (sqlite_master) and a manifest go inside the copy, so scripts/restore.py can rebuild the real
    database with its keys and indexes.
The copy is written to <out>.tmp, checked (quick_check + row counts) and only then renamed over <out>. A manifest JSON
(counts, sha256, timings) is written beside it and printed. Exit 1 on any failure; <out> is left as it was.
"""
import argparse, hashlib, json, os, shutil, socket, sqlite3, subprocess, sys, time

EXCLUDE_DEFAULT = ["trades"]
CHUNK = 5000
# Tables that refer to a launch (by mint) or a wallet go first; launches, wallets and hubs last. Others keep schema order.
ORDER = ["timeline", "posts", "checks", "early_buyers", "gaps", "metrics", "launches", "wallets", "hubs"]


def human(n):
    return f"{n / 1e9:.2f} GB" if n >= 1e9 else f"{n / 1e6:.1f} MB"


def main():
    here = os.path.dirname(os.path.abspath(__file__))
    repo = os.path.dirname(here)
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("--db", default=os.path.join(repo, "data", "assay.db"))
    ap.add_argument("--out", default=os.path.expanduser("~/assay-backup/assay-backup.db"))
    ap.add_argument("--exclude", default=",".join(EXCLUDE_DEFAULT), help="tables to leave out (comma list)")
    ap.add_argument("--pause-ms", type=float, default=15, help=f"sleep after every {CHUNK}-row chunk")
    ap.add_argument("--min-free-gb", type=float, default=8, help="refuse to start with less free space at --out")
    a = ap.parse_args()

    exclude = {t for t in a.exclude.split(",") if t}
    out = os.path.abspath(a.out)
    tmp = out + ".tmp"
    os.makedirs(os.path.dirname(out), exist_ok=True)
    if os.path.exists(tmp):
        os.remove(tmp)
    free = shutil.disk_usage(os.path.dirname(out)).free
    need = max(a.min_free_gb * 1e9, 2.5 * os.path.getsize(out) if os.path.exists(out) else 0)
    if free < need:
        sys.exit(f"backup: only {human(free)} free at {os.path.dirname(out)}, want {human(need)}")

    t0 = time.time()
    src = sqlite3.connect(f"file:{os.path.abspath(a.db)}?mode=ro", uri=True, timeout=60, isolation_level=None)
    src.execute("ATTACH DATABASE ? AS d", (f"file:{tmp}?mode=rwc",))
    for p in ("journal_mode = OFF", "synchronous = OFF", "cache_size = -65536"):
        src.execute(f"PRAGMA d.{p}")

    counts, src_max, spans = {}, {}, {}
    taken_ms = int(time.time() * 1000)
    try:
        schema = src.execute("SELECT type, name, tbl_name, sql FROM main.sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY rowid").fetchall()
        src.execute("CREATE TABLE d._backup_schema (type TEXT, name TEXT, tbl_name TEXT, sql TEXT)")
        src.executemany("INSERT INTO d._backup_schema VALUES (?, ?, ?, ?)", schema)
        tables = [(n, sql) for (ty, n, _, sql) in schema if ty == "table" and n not in exclude]
        tables.sort(key=lambda x: ORDER.index(x[0]) if x[0] in ORDER else len(ORDER))
        for name, sql in tables:
            rowid = "WITHOUT ROWID" not in (sql or "").upper()
            cols = [(r[1], r[2]) for r in src.execute(f'PRAGMA main.table_xinfo("{name}")') if r[6] == 0]   # hidden 0 = stored, not generated
            names = ", ".join(f'"{c}"' for c, _ in cols)
            coldefs = ", ".join(f'"{c}" {t}'.rstrip() for c, t in cols)
            src.execute(f'CREATE TABLE d."{name}" ({coldefs})')
            started, n = int(time.time() * 1000), 0
            if rowid:
                # the table's end as its copy begins: rows added after it belong to the next backup (and the copy ends)
                bound = src.execute(f'SELECT MAX(rowid) FROM main."{name}"').fetchone()[0]
                src_max[name] = bound
                last = -(2 ** 63)
                while bound is not None:
                    # each statement is its own short read (autocommit); rowid order = a sequential read and an append
                    got = src.execute(f'INSERT INTO d."{name}" (rowid, {names}) SELECT rowid, {names} FROM main."{name}" '
                                      f'WHERE rowid > ? AND rowid <= ? ORDER BY rowid LIMIT {CHUNK}', (last, bound)).rowcount
                    if got <= 0:
                        break
                    n += got
                    last = src.execute(f'SELECT MAX(rowid) FROM d."{name}"').fetchone()[0]
                    if a.pause_ms:
                        time.sleep(a.pause_ms / 1000)
            else:
                n = src.execute(f'INSERT INTO d."{name}" ({names}) SELECT {names} FROM main."{name}"').rowcount
            counts[name] = n
            spans[name] = [started, int(time.time() * 1000)]
        try:
            commit = subprocess.run(["git", "-C", repo, "rev-parse", "--short", "HEAD"], capture_output=True, text=True, timeout=10).stdout.strip()
        except Exception:
            commit = ""
        manifest = {
            "taken_ms": taken_ms, "host": socket.gethostname(), "source": os.path.abspath(a.db), "assay_commit": commit,
            "excluded": sorted(exclude), "tables": counts, "source_max_rowid": src_max, "copied_ms": spans, "script": "scripts/backup.py v2",
        }
        src.execute("CREATE TABLE d._backup (key TEXT PRIMARY KEY, value TEXT)")
        src.executemany("INSERT INTO d._backup VALUES (?, ?)", [(k, json.dumps(v)) for k, v in manifest.items()])
    except BaseException:
        src.close()
        if os.path.exists(tmp):
            os.remove(tmp)
        raise
    read_s = time.time() - t0
    src.execute("DETACH DATABASE d")
    src.close()

    # Check the copy before it replaces the last good one.
    chk = sqlite3.connect(f"file:{tmp}?mode=ro", uri=True)
    qc = chk.execute("PRAGMA quick_check").fetchone()[0]
    bad = {t: (n, chk.execute(f'SELECT COUNT(*) FROM "{t}"').fetchone()[0]) for t, n in counts.items()}
    bad = {t: v for t, v in bad.items() if v[0] != v[1]}
    chk.close()
    if qc != "ok" or bad:
        os.remove(tmp)
        sys.exit(f"backup: the copy failed its check (quick_check {qc!r}, count mismatches {bad}); the last good copy is untouched")

    h = hashlib.sha256()
    with open(tmp, "rb") as f:
        for block in iter(lambda: f.read(1 << 20), b""):
            h.update(block)
    with open(tmp, "rb+") as f:
        os.fsync(f.fileno())
    os.replace(tmp, out)
    manifest.update({"file": out, "bytes": os.path.getsize(out), "sha256": h.hexdigest(), "read_s": round(read_s, 1), "total_s": round(time.time() - t0, 1)})
    with open(out + ".json", "w") as f:
        json.dump(manifest, f, indent=1)
    print(json.dumps(manifest))


if __name__ == "__main__":
    main()
