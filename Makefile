# Linux as a galaxy. `make` builds the dataset if it is missing and serves the site.
CACHE ?= $(HOME)/.cache/linux-galaxy
PORT  ?= 8137
DATA  := $(CACHE)/data

run: site/data
	@python3 scripts/serve.py $(PORT)

# The dataset lives outside the repository; the site reads it through a symlink.
site/data: $(DATA)/index.json
	ln -sfn $(DATA) site/data

$(DATA)/index.json:
	LINUX_GALAXY_CACHE=$(CACHE) python3 scripts/build_data.py

# Rebuild from the newest kernel history.
data:
	LINUX_GALAXY_CACHE=$(CACHE) python3 scripts/build_data.py --fetch
	ln -sfn $(DATA) site/data

test:
	python3 scripts/test_build_data.py

# A static copy of the site with its dataset, ready for `wrangler pages deploy dist`.
# It mirrors site/ (a file that left site/ leaves dist/ too) and follows the data symlink.
# Cloudflare Pages takes files up to 25 MiB each and 20,000 files on the free plan.
dist: site/data
	rsync -a --copy-links --delete --exclude .DS_Store site/ dist/
	@big="$$(find dist -type f -size +25600k)"; n=$$(find dist -type f | wc -l | tr -d ' '); \
	if [ -n "$$big" ]; then echo "over 25 MiB, too large for Cloudflare Pages:"; echo "$$big"; exit 1; fi; \
	if [ $$n -gt 20000 ]; then echo "$$n files, over the Cloudflare Pages limit of 20,000"; exit 1; fi; \
	echo "dist/ is ready: $$n files, $$(du -sh dist | cut -f1), largest $$(ls -S dist/data | head -1). Deploy with: wrangler pages deploy dist"

.PHONY: run data test dist
