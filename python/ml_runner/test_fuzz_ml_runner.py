"""Regression and deterministic corpus fuzz tests for ml_runner."""

import math
import pytest

from ml_runner.fuzz_ml_runner import TestOneInput
from ml_runner.hyperparams import TypeParseError, validate_and_convert


@pytest.mark.parametrize(
    "payload",
    [
        b"",
        b"\x00",
        b"\x00C=1.0",
        b"\x00C=nan",
        b"\x00C=inf",
        b"\x00C=-inf",
        b"\x00max_iter=-5",
        b"\x00unknown=123",
        b"\x00===bad===",
        b"\x00n_estimators=None",
        b"\x01",
        b"\x01a,b,label\n1,2,0\n",
        b"\x01\xff\xfe\x00\x01",
        b"\x01col1,col2\n\n\n",
    ],
)
def test_fuzz_corpus_does_not_crash(payload: bytes) -> None:
    """Atheris TestOneInput handles malformed params and CSV bytes cleanly."""
    TestOneInput(payload)


@pytest.mark.parametrize("bad_float", ["nan", "NaN", "inf", "-inf", "Infinity", "-Infinity"])
def test_hyperparams_rejects_non_finite_floats(bad_float: str) -> None:
    """Non-finite floats must not bypass _positive_float validation."""
    with pytest.raises(TypeParseError):
        validate_and_convert("logistic_regression", {"C": bad_float})

    res = validate_and_convert("logistic_regression", {"C": "1.5"})
    assert math.isfinite(res["C"])
