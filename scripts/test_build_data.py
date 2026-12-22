#!/usr/bin/env python3
"""Checks for build_data.py: a fixture log through the parser, then a real throwaway repo end to end.

Run: python3 scripts/test_build_data.py
"""
import gzip
import json
import os
import struct
import subprocess
import sys
import tempfile
import unittest
from array import array
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import build_data as bd

FIXTURE = (
    b"\x01" + b"a" * 40 + b"\x00Ada Lovelace\x001113690036\x00\x00Linux-2.6.12-rc2\x00\n\n"
    b"10\t0\tdrivers/net/tg3.c\n5\t2\tinclude/linux/netdevice.h\n-\t-\tDocumentation/logo.gif\n3\t0\tMakefile\n"
    b"\x01" + b"b" * 40 + b"\x00dev@example.org\x001200000000\x00" + b"a" * 40 +
    b"\x00net: fix NULL pointer dereference, reported by bob@example.com\x00\n\n"
    b"1\t1\tnet/core/dev.c\n"
    b"\x01" + b"c" * 40 + b"\x00Linus Torvalds\x001300000000\x00" + b"a" * 40 + b" " + b"b" * 40 +
    b"\x00Merge branch 'for-linus' of git://example/net\x00\n"
    b"\x01" + b"d" * 40 + b"\x00Ada Lovelace\x001400000000\x00" + b"c" * 40 +
    b"\x00Revert \"net: fix NULL pointer dereference\"\x00\n\n"
    b"0\t40\t\"fs/ext4/na\\303\\257ve.c\"\n2\t0\tinclude/linux/fs.h\n"
    b"\x01" + b"e" * 40 + b"\x00Ada Lovelace\x001500000000\x00" + b"d" * 40 + b"\x00sched: tidy headers\x00\n\n"
    b"4\t4\tinclude/linux/sched.h\n"
)


class Units(unittest.TestCase):
    def test_classify(self):
        self.assertEqual(bd.classify('Revert "x86: add foo"'), bd.KIND_REVERT)
        self.assertEqual(bd.classify("mm: fix use-after-free in slab"), bd.KIND_FIX)
        self.assertEqual(bd.classify("ext4: add support for fast commit"), bd.KIND_FEATURE)
        self.assertEqual(bd.classify("net: fix and add things"), bd.KIND_FIX)  # fix outranks feature
        self.assertEqual(bd.classify("sched: tidy up prefixes"), bd.KIND_OTHER)  # no match inside words

    def test_dir_key_and_arm(self):
        self.assertEqual(bd.dir_key("drivers/net/ethernet/intel/e1000/main.c"), "drivers/net")
        self.assertEqual(bd.dir_key("mm/slab.c"), "mm")
        self.assertEqual(bd.dir_key("Makefile"), "(top level)")
        self.assertEqual(bd.ARMS[bd.arm_of("drivers/net")][0], "drivers")
        self.assertEqual(bd.ARMS[bd.arm_of("MAINTAINERS")][0], "docs")
        self.assertEqual(bd.ARMS[bd.arm_of("some-new-dir/x")][0], "core")

    def test_rename_destinations(self):
        self.assertEqual(bd.dest_path("drivers/{video => video/fbdev}/core.c"), "drivers/video/fbdev/core.c")
        self.assertEqual(bd.dest_path("arch/arm/boot/dts/{ => vendor}/board.dts"), "arch/arm/boot/dts/vendor/board.dts")
        self.assertEqual(bd.dest_path("fs/{old => }/x.c"), "fs/x.c")
        self.assertEqual(bd.dest_path("README => Documentation/README"), "Documentation/README")
        self.assertEqual(bd.dest_path("mm/slab.c"), "mm/slab.c")

    def test_no_email_leaves_the_parser(self):
        self.assertEqual(bd.scrub_name("jdoe@example.com"), "jdoe")
        self.assertEqual(bd.scrub_name("Jane Doe <jane.doe@corp.example.com>"), "Jane Doe jane.doe")
        self.assertEqual(bd.scrub_name("eparis@redhat"), "eparis")  # truncated address, no top-level domain
        self.assertEqual(bd.scrub_name("James.Smart@Emulex.Com"), "James.Smart")
        self.assertEqual(bd.scrub_name("jie@chenjie6@huwei.com"), "jie")
        self.assertEqual(bd.scrub_name("P@Draig Brady"), "P@Draig Brady")  # a stylised name, not an address
        self.assertEqual(bd.scrub_subject("MAINTAINERS: move to a@b.org"), "MAINTAINERS: move to [email]")
        self.assertEqual(bd.scrub_subject("x86/mm: handle foo@plt relocations"), "x86/mm: handle foo@plt relocations")

    def test_size_byte(self):
        self.assertEqual(bd.size_byte(0), 0)
        self.assertEqual(bd.size_byte(6_800_000), 250)
        self.assertEqual(bd.size_byte(10**12), 255)


class ParseFixture(unittest.TestCase):
    def test_records(self):
        recs, firsts = bd.parse_log(FIXTURE, watch=("fs/",))
        self.assertEqual(len(recs), 5)
        ts, h, author, key, added, removed, files, flags, subject = recs[0]
        self.assertEqual((ts, h, author), (1113690036, "a" * 40, "Ada Lovelace"))
        self.assertEqual((key, added, removed, files), ("drivers/net", 18, 2, 4))  # binary file counts as a file
        self.assertEqual(flags, bd.KIND_OTHER)
        self.assertEqual(recs[1][2], "dev")  # email-shaped author name reduced to its local part
        self.assertEqual(recs[1][8], "net: fix NULL pointer dereference, reported by [email]")
        self.assertEqual((recs[1][3], recs[1][7]), ("net/core", bd.KIND_FIX))
        self.assertEqual((recs[2][3], recs[2][7], recs[2][6]), ("(merge)", bd.FLAG_MERGE, 0))
        self.assertEqual((recs[3][3], recs[3][7]), ("fs/ext4", bd.KIND_REVERT))  # quoted path, include/ loses
        self.assertEqual(recs[4][3], "include/linux")  # headers only: stays in include, arm is core
        self.assertEqual(bd.ARMS[bd.arm_of(recs[4][3])][0], "core")
        self.assertEqual(firsts, {"fs/": (1400000000, "d" * 40)})
        self.assertNotIn(b"@", repr(recs).encode())


class EndToEnd(unittest.TestCase):
    def test_tiny_repo(self):
        with tempfile.TemporaryDirectory() as tmp:
            repo, out = Path(tmp) / "repo", Path(tmp) / "out"
            clock = [1113690036]

            def git(*args, name="Ada Lovelace"):
                clock[0] += 86400 * 200
                env = dict(os.environ, GIT_AUTHOR_NAME=name, GIT_AUTHOR_EMAIL="secret@example.com",
                           GIT_COMMITTER_NAME="C", GIT_COMMITTER_EMAIL="c@example.com",
                           GIT_AUTHOR_DATE=f"{clock[0]} +0000", GIT_COMMITTER_DATE=f"{clock[0]} +0000",
                           GIT_CONFIG_GLOBAL=os.devnull, GIT_CONFIG_SYSTEM=os.devnull)
                return subprocess.run(["git", "-C", str(repo), *args], check=True, env=env,
                                      stdout=subprocess.PIPE).stdout.decode().strip()

            def commit(subject, files, **kw):
                for path, text in files.items():
                    (repo / path).parent.mkdir(parents=True, exist_ok=True)
                    (repo / path).write_text(text)
                git("add", "-A")
                git("commit", "-q", "-m", subject, **kw)
                return git("rev-parse", "HEAD")

            repo.mkdir()
            git("init", "-q", "-b", "master")
            (repo / ".mailmap").write_text("Grace Hopper <secret@example.com>\n")  # maps every author here
            first = commit("Import the tree", {"drivers/net/a.c": "1\n2\n3\n", "fs/ext4/b.c": "1\n", "Makefile": "all:\n"})
            git("tag", "-a", "-m", "3.0", "v3.0")
            git("tag", "v3.0-rc1")
            git("checkout", "-q", "-b", "topic")
            commit("net: fix crash on unload", {"net/core/x.c": "x\n"})
            git("checkout", "-q", "master")
            commit("ext4: add fast commit", {"fs/ext4/b.c": "1\n2\n"})
            git("merge", "-q", "--no-ff", "-m", "Merge branch 'topic'", "topic")
            (repo / "sound").mkdir()
            git("mv", "drivers/net/a.c", "sound/a.c")
            commit("sound: move a.c out of drivers", {})
            rust = commit("rust: add kernel crate", {"rust/kernel/lib.rs": "//! kernel\n"})
            tours = Path(tmp) / "tours.json"
            tours.write_text(json.dumps([
                {"id": "a", "title": "A", "hash": first[:12], "body": "{files} files, {added} lines"},
                {"id": "b", "title": "B", "first_in": "rust/", "body": "by {author}"}]))

            index = bd.build(repo, out, jobs=2, tours_file=tours, log=lambda *_: None)

            s = index["stats"]
            self.assertEqual((s["commits"], s["merges"], s["authors"]), (6, 1, 1))
            self.assertEqual((s["features"], s["fixes"], s["reverts"]), (2, 1, 0))
            self.assertRegex(s["build"], r"^[0-9a-f]{12}$")
            self.assertEqual([r["v"] for r in index["releases"]], ["v3.0"])  # -rc tags are not releases
            self.assertTrue(index["releases"][0]["major"])
            self.assertEqual(index["tours"][0]["body"], "4 files, 6 lines")  # includes .mailmap
            self.assertEqual((index["tours"][1]["hash"], index["tours"][1]["index"]), (rust[:16], 5))
            self.assertEqual(index["tours"][1]["body"], "by Grace Hopper")  # .mailmap applied
            self.assertEqual(sum(index["months"]["n"]), 6)
            self.assertEqual(sum(a["n"] for a in index["arms"]), 6)
            self.assertEqual(json.loads((out / "authors.json").read_text()), {"names": ["Grace Hopper"], "commits": [6]})

            # Decode the chunks the way the browser does.
            rows, hashes, subjects = [], [], []
            for y in index["years"]:
                raw = gzip.decompress((out / f"{y['y']}.bin.gz").read_bytes())
                n, = struct.unpack_from("<I", raw)
                self.assertEqual(n, y["n"])
                self.assertEqual(len(raw), 4 + 10 * n)
                ts, author, dirs = array("I"), array("H"), array("H")
                ts.frombytes(raw[4:4 + 4 * n])
                author.frombytes(raw[4 + 4 * n:4 + 6 * n])
                dirs.frombytes(raw[4 + 6 * n:4 + 8 * n])
                rows += zip(ts, author, [index["dirs"][d]["name"] for d in dirs], raw[4 + 8 * n:4 + 9 * n], raw[4 + 9 * n:])
                det = gzip.decompress((out / f"{y['y']}.detail.gz").read_bytes())
                off = array("I")
                off.frombytes(det[4 + 20 * n:4 + 20 * n + 4 * (n + 1)])
                text = det[4 + 24 * n + 4:]
                hashes += [det[4 + 8 * i:12 + 8 * i].hex() for i in range(n)]
                subjects += [text[off[i]:off[i + 1]].decode() for i in range(n)]
            self.assertEqual([r[0] for r in rows], sorted(r[0] for r in rows))
            self.assertEqual([r[2] for r in rows], ["drivers/net", "net/core", "fs/ext4", "(merge)", "sound", "rust/kernel"])
            self.assertEqual([r[4] for r in rows], [0, bd.KIND_FIX, bd.KIND_FEATURE, bd.FLAG_MERGE, 0, bd.KIND_FEATURE])
            self.assertEqual(rows[4][3], 0)  # a pure move changes no lines
            self.assertEqual(rows[0][3], bd.size_byte(6))
            self.assertEqual((hashes[0], hashes[5]), (first[:16], rust[:16]))
            self.assertEqual(subjects[1], "net: fix crash on unload")
            for f in out.iterdir():
                data = gzip.decompress(f.read_bytes()) if f.suffix == ".gz" else f.read_bytes()
                self.assertNotIn(b"example.com", data, f.name)


if __name__ == "__main__":
    unittest.main()
