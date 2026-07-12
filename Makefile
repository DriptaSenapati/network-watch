.PHONY: seed calibrate test run dev

seed:
	python -m backend.seed

calibrate:
	pytest backend/tests/test_calibration.py -v -s

test:
	pytest backend/tests -v

run:
	uvicorn backend.main:app --reload

# Runs backend (uvicorn --reload) and frontend (next dev) together.
dev:
	bash scripts/dev.sh
