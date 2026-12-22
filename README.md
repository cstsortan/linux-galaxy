# Linux as a galaxy

Every commit in the Linux kernel's git history, drawn as one star in a spiral galaxy you can fly
through. The core is April 2005, the rim is today. Each spiral arm is a part of the kernel, each
developer is a constellation, and each release is a ring.

![The whole galaxy: 1,519,961 commits](docs/screenshot.jpg)

| A developer's constellation | A stop on the tour |
| --- | --- |
| ![12,825 commits by one developer, joined in order](docs/constellation.jpg) | ![The commit that removed the Big Kernel Lock](docs/tour.jpg) |

## Run it

```sh
make
```

Then open <http://localhost:8137>. That one command does everything that is missing:

1. clones the kernel into `~/.cache/linux-galaxy/linux.git` (5.7 GB, about 8 minutes on a fast line),
2. reads every commit and writes the dataset to `~/.cache/linux-galaxy/data` (53.5 MB, a little over
   3 minutes on an M1 Pro with 10 cores),
3. links it into `site/data` and serves `site/` on port 8137.

After the first run, `make` only starts the server. Nothing generated is ever written into the
repository: the clone and the dataset live in the cache folder, and `site/data` is a gitignored
symlink.

| Command | What it does |
| --- | --- |
| `make` | Build the dataset if it is missing, then serve the site |
| `make data` | Fetch the newest kernel history and rebuild the dataset |
| `make test` | Run the preprocessing tests (7 tests, under 2 seconds, no kernel clone needed) |
| `make dist` | Write a static copy of the site and its dataset into `dist/`, ready to deploy |
| `make PORT=9000` | Serve on another port |
| `make CACHE=/some/dir` | Keep the clone and the dataset somewhere else |

Requirements: `git`, `python3` (standard library only; tested with 3.13), `make`, about 6 GB of
free disk, and a browser with WebGPU or at least WebGL 2 (tested in Chrome on macOS). There is
nothing to install and no build step for the site: it is plain HTML, CSS and ES modules.

The site is static. `scripts/serve.py` is only a file server (it adds `Cache-Control: no-cache` so a
rebuilt dataset is picked up); any static host works.

## Deploy it

```sh
make dist
```

writes a complete copy of the site with its dataset into `dist/` (gitignored): 61 files, 53.7 MB,
the largest 3.3 MB. Any static host can serve that folder as it is. On Cloudflare Pages:

```sh
wrangler pages deploy dist
```

- **Limits.** Pages takes files of up to 25 MiB and 20,000 files per site on the free plan.
  `make dist` checks both and stops if either is exceeded.
- **The `.gz` files need no special headers.** The page fetches a year chunk as an ordinary file,
  recognises gzip by its first bytes and unpacks it with `DecompressionStream`. A host that sends
  `Content-Encoding: gzip` for those files works too: the browser has then unpacked them already,
  and the page uses the bytes as they are.
- **Caching.** `site/_headers` (read by Cloudflare Pages, ignored by other hosts) lets browsers keep
  the year chunks and the fonts for a year. That is safe for the chunks because each is requested as
  `2019.bin.gz?v=<build>`, and the build id in `index.json` is a hash of every chunk, so a rebuilt
  dataset has new addresses. `index.json` and `authors.json` are checked for changes on every visit.

Checked by serving `dist/` three ways and loading the page in Chrome: with `python3 -m http.server`
(no `Content-Encoding`), with a server that adds `Content-Encoding: gzip` to the `.gz` files, and
with `wrangler pages dev dist` (4.177.0), which applies `_headers`. All 1,519,961 stars loaded each
time and a commit's details opened. It has not been checked on a live Pages deployment.

## What you are looking at

- **Radius is time.** The first commit sits at the core and the newest at the rim, linearly.
- **Arms are subsystems.** Drivers, architectures, filesystems, networking, sound, memory management,
  core kernel, documentation, tools and tests, and Rust. Inside an arm, each second-level directory
  (`drivers/net`, `fs/btrfs`, ...) has its own strand. Merge commits form the faint violet disc
  between the arms.
- **Size is lines changed** (added plus removed, on a log scale).
- **Colour is the kind of change**: new feature, fix, revert, or other. A switch recolours the galaxy
  by subsystem instead.
- **Rings are releases**, v2.6.12 to v7.4. The x.0 releases are labelled.
- **Find a developer** by name to light up their commits, joined in order within each arm. The link
  is shareable (`#dev=Name`).
- **Click a star** for its commit: hash, author, date, subject, size, and a link to the original on
  git.kernel.org.
- **Play** grows the galaxy from 2005 to today; the timeline is a commits-per-month histogram you
  can scrub.
- **The tour** visits seven moments, each checked against the repository (below).

Controls: drag to look, scroll or pinch to fly toward the pointer, `W` `A` `S` `D` to fly, `E` `Q` to
rise and sink, `Shift` to go faster. Two fingers slide sideways on a touch screen.

## The numbers

Measured on 22 December 2026 at `19a5241d15ae` (two days after v7.4). The UI reads its copy from
the dataset, so these update when you run `make data`.

| | |
| --- | ---: |
| Commits (stars) | 1,519,961 |
| of which merges | 114,925 |
| Developers (author names) | 35,359 |
| Lines added | 83,633,957 |
| Lines removed | 38,790,963 |
| Classified as feature | 318,873 |
| Classified as fix | 285,690 |
| Classified as revert | 6,180 |
| Release rings | 114 |
| First commit | 16 April 2005 |

### Why it does not say "30 years"

Linux began in 1991, but its git history begins on 16 April 2005 with `1da177e4c3f4`, which imported
the whole 2.6.12-rc2 tree in one commit. Earlier history exists only as reconstructions from
BitKeeper and release tarballs, with a different shape and reliability, and it is not included. So
the title is just "Linux as a galaxy", and the page states the true span: April 2005 to December
2026, a little under 22 years.

### How the numbers were checked

| Claim | Check | Result |
| --- | --- | --- |
| Commit count | `git rev-list --count HEAD` | 1,519,961, and the build asserts it parsed exactly that many |
| Merges | `git rev-list --count --merges HEAD` | 114,925 |
| Developers | `git shortlog -sn HEAD \| wc -l` | 35,371. The dataset has 35,359: 11 pairs merge once email-shaped names are reduced (see Privacy), and one commit has no author name |
| Lines | `git diff --shortstat 4b825dc6 HEAD` (empty tree to HEAD) | 44,838,923 lines in the tree; added minus removed is 44,842,994, within 0.01% (merge resolutions and rename detection account for the rest) |
| A star's details | clicked a random star (`65836112fc24`) and compared with `git show` | hash, author, date, subject, 1 file, 13 insertions all match; the git.kernel.org link returns 200 |

### Tour moments

Each stop is looked up in the data at build time (by hash, by "first commit to touch a path", or
HEAD); the build fails if one is missing, and the line counts and author in a caption are filled in
from the parsed commit. The other facts in the captions were checked by hand with git:

| Stop | Commit | Checked facts |
| --- | --- | --- |
| The first star | `1da177e4c3f4`, Linus Torvalds, 16 Apr 2005 | 17,291 files, 6,718,755 lines |
| KVM | `6aa8b732ca01`, Avi Kivity, 10 Dec 2006 | 18 files, 9,814 lines added; released in 2.6.20 |
| The Big Kernel Lock is gone | `4ba8216cd905`, Arnd Bergmann, 5 Mar 2011 | 2 lines added, 232 removed (`lib/kernel_lock.c`, `smp_lock.h`); released in 2.6.39 |
| io_uring | `2b188cc1bb85`, Jens Axboe, 28 Feb 2019 | 12 files, 1,390 lines added; released in 5.1 |
| Rust enters the kernel | `12f577216a49`, Miguel Ojeda, 28 Sep 2022 | first commit to add a file under `rust/`; 51 lines; released in 6.1 |
| Seven years arrive in one hour | `1c6fdbd8f246`, Kent Overstreet, 22 Oct 2023 | 2,763 non-merge commits touch `fs/bcachefs` with a commit date inside one hour of that day; their author dates run from 2016 to 2023; released in 6.7; removed by `f2c61db29f27` on 29 Sep 2025 |
| The rim | HEAD | 104,528 commits in 2026, one every five minutes on average |

## Privacy

Developer names only. Email addresses are never extracted: the `git log` format asks for the
mailmapped author name (`%aN`) and no email field. Two leaks remain possible and both are closed:

- Some authors committed with their address as their *name*. Those are reduced to the part before
  the `@` (414 names), and the build fails if any author name still looks like an address.
- Addresses inside commit subjects are replaced with `[email]`.

Commit message bodies (where `Signed-off-by:` lines live) are not read at all.

### Visit counting

The public site counts visits with [Umami](https://umami.is) running on the author's own server.
The script sets no cookies and stores nothing in the browser. Each report carries the page address
without its `#dev=Name` part, the page title, the referrer, the browser language and the screen
size; the server also sees what any web server sees, the IP address and the browser's user agent.
Four actions are counted by name only (tour started, play pressed, developer searched, star
clicked), never who was searched for or which star was clicked.

Reports are sent only from `linux-galaxy.tsortanidis.app`. A copy you run or host yourself still
loads the script but reports nothing; to leave it out, delete the `<script>` tag in the head of
`site/index.html`. The site works the same when the script is blocked.

## How it works

### Preprocessing (`scripts/build_data.py`)

`git rev-list HEAD` lists the commits; ten workers then run
`git log --no-walk --stdin -M --numstat --use-mailmap` over shards of 4,000. Per commit it keeps:

- 8 bytes of hash, author name, committer timestamp (when the commit landed in this history),
- lines added and removed and files touched, with rename detection so that a pure move counts as
  zero lines,
- the directory it mostly changed (by lines; `include/` only wins when nothing else was touched),
- a merge flag and a kind, guessed cheaply from the subject line.

A blobless clone would be much smaller, but `--numstat` needs file contents, and a blobless
clone would fetch them from the server commit by commit. So the script makes a full bare clone of
the one branch, outside the repository.

### Dataset

| File | Size | Contents |
| --- | ---: | --- |
| `index.json` | 48 KB | totals, a build id, arms, 922 directories, releases, tour stops, commits per month |
| `authors.json` | 658 KB | names, by commit count |
| `2005.bin.gz` ... `2026.bin.gz` | 6.3 MB in all | per star: timestamp, author, directory, size, kind. 10 bytes each before gzip |
| `2005.detail.gz` ... `2026.detail.gz` | 46.4 MB in all | hashes, exact line counts, subjects. Loaded one year at a time, only when you inspect a star from that year |

The galaxy is on screen after 7 MB of download; stars appear year by year as chunks arrive.

### Rendering (`site/js`)

- Star positions are computed in the browser from (time, directory), 20 bytes per star in one GPU
  buffer.
- WebGPU draws every star as an instanced, additively blended sprite into a 16-bit float target,
  then a six-level bloom and a hue-preserving tone map. The WebGL 2 fallback runs the same shaders
  ported to GLSL with point sprites; add `?renderer=webgl2` to see it. Without either, the page says
  so and explains what to do.
- Level of detail is in the vertex shader: a star smaller than a pixel keeps its light but not its
  footprint, and distant regions are thinned at random with the survivors brightened to match.
- Time playback draws a prefix of the buffer, because stars are sorted by time.
- Picking is a brute-force scan on the CPU, about 9 ms for all stars.
- If frames run slow, the render resolution steps down, to half at most.

Measured on a MacBook Pro (M1 Pro, 16 GB) in Chrome with all 1,519,961 stars loaded: 240
consecutive `requestAnimationFrame` intervals per scene, canvas at a device pixel ratio of 2.

| Renderer | Resolution | Scene | Frame rate |
| --- | --- | --- | --- |
| WebGPU | 3024 x 1964 (Retina) | overview, close-up, constellation of 47,710 commits, playback | 60 fps, 95th-percentile frame 16.8 ms |
| WebGL 2 | 3024 x 1964 (Retina) | overview, close-up, constellation of 47,710 commits | 60 fps, 95th-percentile frame 16.8 ms |

Add `?fps=1` for a frame counter and `?intro=0` to skip the opening shot.

## Known limits

- **Kind is a heuristic** on the subject line ("fix", "add support", "Revert ..."). More than half of
  all commits match nothing and are "other".
- **Time is commit time**, not author time, so a history that was replayed onto the tree in one go
  lands in one spot. The bright knot in the filesystems arm is exactly that (see the bcachefs stop).
- **One directory per commit.** A commit touching many areas is filed under the one with most lines.
- **Three small histories were merged in from elsewhere** (early Btrfs, greybus and one stray
  branch), with paths relative to their own roots. Their early commits are filed with the top-level
  files in the tools arm, or under core kernel.
- **Names are as git has them** after `.mailmap`. One person committing under two spellings is two
  constellations.
- **Author ids are 16-bit**, enough for 65,534 developers. The build stops with a message beyond that.

## Layout

```
scripts/build_data.py       clone, extract, write the dataset
scripts/test_build_data.py  tests, including an end-to-end run on a throwaway repository
scripts/tours.json          the tour stops
scripts/serve.py            static file server
site/                       the site (index.html, style.css, js/, fonts/)
site/_headers               cache rules for Cloudflare Pages
docs/                       screenshots
LICENSE                     MIT
```

## Licence

The code is under the MIT License; see [`LICENSE`](LICENSE). The fonts are Old Standard TT and
Commit Mono, both under the SIL Open Font License; their licence texts are in `site/fonts/`.
