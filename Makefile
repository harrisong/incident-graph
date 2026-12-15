.PHONY: build test benchmark dashboard browser browser-test clean

build:
	python3 scripts/build.py

test: build
	python3 -m unittest discover -s tests -v

benchmark: build
	python3 -m incident_bench benchmark --agent rules --seeds 7,19,41

dashboard:
	python3 -m incident_bench serve

browser:
	npm ci --prefix browser
	npm run build --prefix browser

browser-test: browser
	npm exec --prefix browser -- playwright install chromium
	npm test --prefix browser
	python3 -m incident_bench rescore browser/test-results

clean:
	python3 -c "import shutil; shutil.rmtree('build', ignore_errors=True)"
