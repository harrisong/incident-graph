.PHONY: build test benchmark dashboard clean

build:
	python3 scripts/build.py

test: build
	python3 -m unittest discover -s tests -v

benchmark: build
	python3 -m incident_bench benchmark --agent rules --seeds 7,19,41

dashboard:
	python3 -m incident_bench serve

clean:
	python3 -c "import shutil; shutil.rmtree('build', ignore_errors=True)"
