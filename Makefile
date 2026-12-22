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

.PHONY: run data test
