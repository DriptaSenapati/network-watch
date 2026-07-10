.PHONY: seed calibrate test run

seed:
	python -m backend.seed

calibrate:
	pytest backend/tests/test_calibration.py -v -s

test:
	pytest backend/tests -v

run:
	uvicorn backend.main:app --reload
