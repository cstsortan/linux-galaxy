#!/usr/bin/env python3
"""Build the Linux Galaxy dataset from the kernel's git history.

Reads `git log --numstat` from a bare clone of torvalds/linux and writes
compact per-year binary chunks plus small JSON indexes. Stdlib only.

Privacy: only author *names* are read (%aN). Email addresses are never
requested from git, and anything email-shaped that appears inside a name or
a subject line is scrubbed before it is written.
"""
import argparse
import gzip
import hashlib
import json
import math
import os
import re
import struct
import subprocess
import sys
import time
from array import array
from collections import Counter, defaultdict
from concurrent.futures import ProcessPoolExecutor
from pathlib import Path

CACHE = Path(os.environ.get("LINUX_GALAXY_CACHE", Path.home() / ".cache" / "linux-galaxy"))
# GitHub mirror of git.kernel.org/pub/scm/linux/kernel/git/torvalds/linux.git (same history, faster to clone).
REPO_URL = "https://github.com/torvalds/linux.git"
HERE = Path(__file__).resolve().parent

# One record per commit: \x01 hash \0 author name \0 committer time \0 parents \0 subject \0, then numstat lines.
FMT = "%x01%H%x00%aN%x00%ct%x00%P%x00%s%x00"

# Spiral arms. Order is the arm id used in the data files.
ARMS = [
    ("drivers", "Drivers", ["drivers", "firmware"]),
    ("arch", "Architectures", ["arch"]),
    ("fs", "Filesystems", ["fs"]),
    ("net", "Networking", ["net"]),
    ("sound", "Sound", ["sound"]),
    ("mm", "Memory management", ["mm"]),
    ("core", "Core kernel", ["kernel", "init", "ipc", "lib", "block", "crypto", "security",
                             "virt", "io_uring", "certs", "usr", "include"]),
    ("docs", "Documentation", ["Documentation", "LICENSES", "MAINTAINERS"]),
    ("tools", "Tools, tests and build", ["tools", "scripts", "samples", "(top level)"]),
    ("rust", "Rust", ["rust"]),
    ("merge", "Merges", ["(merge)"]),
]
ARM_ID = {top: i for i, (_, _, tops) in enumerate(ARMS) for top in tops}
CORE, MERGE = ARM_ID["kernel"], ARM_ID["(merge)"]

KIND_OTHER, KIND_FEATURE, KIND_FIX, KIND_REVERT = 0, 1, 2, 3
FLAG_MERGE = 4
RE_REVERT = re.compile(r'^\s*(\[[^\]]*\]\s*)*revert\b', re.I)
RE_FIX = re.compile(
    r'\b(fix(es|ed|ing|up|ups)?|bug(s|fix|fixes)?|leak(s|ed|ing)?|oops|crash(es)?|regression|race|deadlock|'
    r'overflow|underflow|use[- ]after[- ]free|null pointer|typos?|workaround|broken|incorrect|wrong|'
    r'missing|avoid|prevent|correct(ly|s)?)\b', re.I)
RE_FEATURE = re.compile(
    r'\b(add(s|ed|ing)?|introduc(e|es|ed|ing)|implement(s|ed|ing|ation)?|support(s|ed|ing)?|'
    r'enabl(e|es|ed|ing)|new|initial|creat(e|es|ed|ing)|allow(s|ed|ing)?|provid(e|es|ed|ing))\b', re.I)
RE_EMAIL = re.compile(r'<?\b([\w.+-]+)@[\w-]+(\.[\w-]+)+\b>?')
# In a name the host may be dotted (any case) or a bare lowercase word: some authors are recorded as
# "user@company" or even "user@host@company.com". Whatever follows the host goes too.
RE_NAME_EMAIL = re.compile(r'<?([\w.+-]+)@(?:[\w-]+(?:\.[\w-]+)+|[a-z0-9][a-z0-9.-]*)(?:@\S*)?>?')
RE_RENAME = re.compile(r'\{[^{}]* => ([^{}]*)\}')
RE_RELEASE = re.compile(r'^v(\d+)\.(\d+)(?:\.(\d+))?$')


def classify(subject):
    """Cheap kind of change, from the subject line only."""
    if RE_REVERT.search(subject):
        return KIND_REVERT
    if RE_FIX.search(subject):
        return KIND_FIX
    if RE_FEATURE.search(subject):
        return KIND_FEATURE
    return KIND_OTHER


def scrub_name(name):
    """Author display name with any email address reduced to its local part."""
    return RE_NAME_EMAIL.sub(lambda m: m.group(1), name).strip(' <>"') or "(unknown)"


def scrub_subject(subject):
    return RE_EMAIL.sub("[email]", subject)


def dest_path(path):
    """Where a changed file ends up. numstat prints renames as a/{old => new}/c or as old => new."""
    if " => " not in path:
        return path
    path = RE_RENAME.sub(r"\1", path)
    return path.split(" => ", 1)[-1].replace("//", "/")


def dir_key(path):
    """Second-level directory of a changed path: drivers/net/x.c -> drivers/net, mm/slab.c -> mm."""
    parts = path.split("/", 2)
    if len(parts) == 1:
        return "MAINTAINERS" if parts[0] == "MAINTAINERS" else "(top level)"
    return parts[0] if len(parts) == 2 else parts[0] + "/" + parts[1]


def arm_of(key):
    return ARM_ID.get(key.split("/", 1)[0], CORE)


def dominant_key(weights):
    """Pick the directory a commit belongs to: heaviest arm, then heaviest directory in it.

    Headers under include/ only win when nothing else was touched, so a driver
    change that also edits its header stays in the drivers arm.
    """
    pool = {k: w for k, w in weights.items() if not k.startswith("include")} or weights
    arms = defaultdict(int)
    for k, w in pool.items():
        arms[arm_of(k)] += w
    best = max(arms, key=lambda a: (arms[a], -a))
    return max((k for k in pool if arm_of(k) == best), key=lambda k: (pool[k], k))


def parse_log(raw, watch=()):
    """Parse `git log --format=FMT --numstat` output.

    Returns (records, firsts). A record is
    (ts, hash_hex, author, key, added, removed, files, flags, subject).
    firsts maps each watched path prefix to the earliest (ts, hash) touching it.
    """
    records, firsts = [], {}
    for rec in raw.split(b"\x01")[1:]:
        h, author, ct, parents, subject, rest = rec.split(b"\x00", 5)
        h = h.decode()
        ts = int(ct)
        merge = b" " in parents
        subject = scrub_subject(subject.decode("utf-8", "replace"))
        added = removed = files = 0
        weights = defaultdict(int)
        for line in rest.decode("utf-8", "replace").split("\n"):
            cols = line.split("\t", 2)
            if len(cols) != 3:
                continue
            a = int(cols[0]) if cols[0] != "-" else 0
            r = int(cols[1]) if cols[1] != "-" else 0
            path = dest_path(cols[2].lstrip('"'))  # git quotes paths with unusual bytes
            added += a
            removed += r
            files += 1
            weights[dir_key(path)] += a + r + 1
            for prefix in watch:
                if path.startswith(prefix) and (prefix not in firsts or (ts, h) < firsts[prefix]):
                    firsts[prefix] = (ts, h)
        key = dominant_key(weights) if weights else ("(merge)" if merge else "(empty)")
        flags = classify(subject) | (FLAG_MERGE if merge else 0)
        records.append((ts, h, scrub_name(author.decode("utf-8", "replace")), key,
                        added, removed, files, flags, subject))
    return records, firsts


def git(repo, *args, stdin=None):
    return subprocess.run(["git", "-C", str(repo), *args], input=stdin, stdout=subprocess.PIPE, check=True).stdout


def extract(job):
    repo, shas, watch = job
    # -M: a moved file is a rename, not thousands of lines deleted and added again.
    raw = git(repo, "log", "--no-walk=unsorted", "--stdin", "-M", "--numstat",
              "--use-mailmap", "--format=" + FMT, stdin="\n".join(shas).encode())
    return parse_log(raw, watch)


def size_byte(lines):
    """Lines changed on a log scale in one byte; the client decodes 2**(q/11) - 1."""
    return min(255, round(11 * math.log2(1 + lines)))


def encode_main(rows, author_id, dir_id):
    """Columns the renderer needs: u32 n, u32 ts[n], u16 author[n], u16 dir[n], u8 size[n], u8 flags[n]."""
    return b"".join([
        struct.pack("<I", len(rows)),
        array("I", [r[0] for r in rows]).tobytes(),
        array("H", [author_id[r[2]] for r in rows]).tobytes(),
        array("H", [dir_id[r[3]] for r in rows]).tobytes(),
        bytes(size_byte(r[4] + r[5]) for r in rows),
        bytes(r[7] for r in rows),
    ])


def encode_detail(rows):
    """Loaded on click: u32 n, hash[n][8], u32 added[n], u32 removed[n], u32 files[n], u32 off[n+1], subjects."""
    subjects = [r[8].encode() for r in rows]
    offsets, pos = [0], 0
    for s in subjects:
        pos += len(s)
        offsets.append(pos)
    return b"".join([
        struct.pack("<I", len(rows)),
        b"".join(bytes.fromhex(r[1][:16]) for r in rows),
        array("I", [min(r[4], 0xFFFFFFFF) for r in rows]).tobytes(),
        array("I", [min(r[5], 0xFFFFFFFF) for r in rows]).tobytes(),
        array("I", [r[6] for r in rows]).tobytes(),
        array("I", offsets).tobytes(),
        b"".join(subjects),
    ])


def write_gz(path, data):
    with open(path, "wb") as f, gzip.GzipFile(fileobj=f, mode="wb", compresslevel=9, mtime=0) as gz:
        gz.write(data)
    return path.stat().st_size


def releases(repo):
    """Final releases (v2.6.12, v3.0, ... no -rc) with the commit time of the tagged commit."""
    out = []
    fmt = "%(refname:short)%09%(*committerdate:unix)%09%(committerdate:unix)"
    for line in git(repo, "for-each-ref", "--format=" + fmt, "refs/tags").decode().splitlines():
        tag, deref, direct = line.split("\t")
        m = RE_RELEASE.match(tag)
        if not m or not (deref or direct):
            continue
        ver = tuple(int(x or 0) for x in m.groups())
        # 2.6.x were the feature releases of their day; from 3.0 on a third number means a stable update.
        if (ver[0] == 2 and ver[1] == 6 and ver[2] >= 12) or (ver[0] >= 3 and m.group(3) is None):
            out.append({"v": tag, "t": int(deref or direct), "major": ver[0] >= 3 and ver[1] == 0, "ver": ver})
    out.sort(key=lambda r: r["ver"])
    for r in out:
        del r["ver"]
    return out


def build(repo, out, jobs=None, rev="HEAD", tours_file=HERE / "tours.json", log=print):
    t_start = time.time()
    out.mkdir(parents=True, exist_ok=True)
    tours = json.loads(Path(tours_file).read_text()) if tours_file else []
    watch = tuple(t["first_in"] for t in tours if "first_in" in t)

    shas = git(repo, "rev-list", rev).decode().split()
    log(f"{len(shas):,} commits reachable from {rev}; reading numstat with {jobs or os.cpu_count()} workers")
    step = 4000
    work = [(str(repo), shas[i:i + step], watch) for i in range(0, len(shas), step)]
    records, firsts = [], {}
    with ProcessPoolExecutor(jobs) as pool:
        for i, (recs, f) in enumerate(pool.map(extract, work)):
            records += recs
            for prefix, hit in f.items():
                firsts[prefix] = min(hit, firsts.get(prefix, hit))
            if i % 25 == 24:
                log(f"  {len(records):,} / {len(shas):,}  ({time.time() - t_start:.0f}s)")
    assert len(records) == len(shas), f"parsed {len(records)} records for {len(shas)} commits"
    records.sort(key=lambda r: (r[0], r[1]))

    authors = Counter(r[2] for r in records)
    author_names = sorted(authors, key=lambda a: (-authors[a], a))
    assert len(author_names) < 0xFFFF, "author ids no longer fit in 16 bits"
    leaked = [a for a in author_names if RE_EMAIL.search(a)]
    assert not leaked, f"email addresses survived in author names: {leaked[:5]}"
    author_id = {a: i for i, a in enumerate(author_names)}
    dirs = Counter(r[3] for r in records)
    dir_names = sorted(dirs, key=lambda d: (-dirs[d], d))
    assert len(dir_names) < 0xFFFF
    dir_id = {d: i for i, d in enumerate(dir_names)}
    unmapped = sorted({d.split("/", 1)[0] for d in dir_names} - set(ARM_ID) - {"(empty)"})
    if unmapped:
        log(f"note: top-level directories filed under core kernel: {', '.join(unmapped)}")

    by_year = defaultdict(list)
    for r in records:
        by_year[time.gmtime(r[0]).tm_year].append(r)
    years, first, total_bytes = [], 0, 0
    digest = hashlib.sha256()  # names this build of the chunks, so a browser can cache them for good
    for year in sorted(by_year):
        rows = by_year[year]
        for name, data in ((f"{year}.bin.gz", encode_main(rows, author_id, dir_id)), (f"{year}.detail.gz", encode_detail(rows))):
            digest.update(data)
            total_bytes += write_gz(out / name, data)
        years.append({"y": year, "n": len(rows), "first": first})
        first += len(rows)

    index_of = {r[1]: i for i, r in enumerate(records)}
    for tour in tours:
        if "first_in" in tour:
            assert tour["first_in"] in firsts, f"tour {tour['id']}: nothing touches {tour['first_in']}"
            full = firsts[tour["first_in"]][1]
        elif tour.get("head"):
            full = shas[0]
        else:
            hits = [h for h in index_of if h.startswith(tour["hash"])]
            assert len(hits) == 1, f"tour {tour['id']}: {tour['hash']} matches {len(hits)} commits"
            full = hits[0]
        r = records[index_of[full]]
        tour.update(index=index_of[full], hash=full[:16], t=r[0], author=r[2], subject=r[8],
                    added=r[4], removed=r[5], files=r[6])
        tour["body"] = tour["body"].format(added=r[4], removed=r[5], files=r[6], author=r[2])

    t0, t1 = records[0][0], records[-1][0]
    month = lambda ts: (lambda g: g.tm_year * 12 + g.tm_mon - 1)(time.gmtime(ts))
    hist = Counter(month(r[0]) for r in records)
    kinds = Counter(r[7] & 3 for r in records if not r[7] & FLAG_MERGE)
    stats = {
        "commits": len(records),
        "merges": sum(1 for r in records if r[7] & FLAG_MERGE),
        "authors": len(author_names),
        "added": sum(r[4] for r in records),
        "removed": sum(r[5] for r in records),
        "features": kinds[KIND_FEATURE], "fixes": kinds[KIND_FIX], "reverts": kinds[KIND_REVERT],
        "first": t0, "last": t1, "head": shas[0], "build": digest.hexdigest()[:12],
    }
    index = {
        "stats": stats,
        "years": years,
        "arms": [{"id": a, "name": n, "n": sum(c for d, c in dirs.items() if arm_of(d) == i)}
                 for i, (a, n, _) in enumerate(ARMS)],
        "dirs": [{"name": d, "arm": arm_of(d), "n": dirs[d]} for d in dir_names],
        "releases": releases(repo),
        "tours": tours,
        "months": {"first": month(t0), "n": [hist[m] for m in range(month(t0), month(t1) + 1)]},
    }
    (out / "authors.json").write_text(json.dumps(
        {"names": author_names, "commits": [authors[a] for a in author_names]},
        ensure_ascii=False, separators=(",", ":")))
    (out / "index.json").write_text(json.dumps(index, ensure_ascii=False, separators=(",", ":")))
    total_bytes += sum((out / f).stat().st_size for f in ("authors.json", "index.json"))
    log(f"wrote {len(years)} year chunks, {total_bytes / 1e6:.1f} MB, in {time.time() - t_start:.0f}s -> {out}")
    log(json.dumps(stats, indent=1))
    return index


def main():
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("--repo", type=Path, default=CACHE / "linux.git", help="bare clone of the kernel (cloned if missing)")
    ap.add_argument("--url", default=REPO_URL)
    ap.add_argument("--out", type=Path, default=CACHE / "data")
    ap.add_argument("--jobs", type=int, default=None)
    ap.add_argument("--fetch", action="store_true", help="update an existing clone before building")
    args = ap.parse_args()
    if not args.repo.exists():
        # A full clone: --numstat needs file contents, so a blobless clone would fetch blobs commit by commit.
        print(f"cloning {args.url} -> {args.repo} (about 6 GB, one time)")
        args.repo.parent.mkdir(parents=True, exist_ok=True)
        subprocess.run(["git", "clone", "--bare", "--single-branch", "--branch", "master", "--progress",
                        args.url, str(args.repo)], check=True)
    elif args.fetch:
        subprocess.run(["git", "-C", str(args.repo), "fetch", "--tags", "origin", "master:master"], check=True)
    build(args.repo, args.out, args.jobs)


if __name__ == "__main__":
    sys.exit(main())
