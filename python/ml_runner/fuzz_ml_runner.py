"""Atheris fuzzing harness for ml_runner pure parsers and validators."""

from __future__ import annotations

import sys
import tempfile
from pathlib import Path

try:
    import atheris  # type: ignore[import-not-found]
except ImportError:  # pragma: no cover
    atheris = None

if atheris is not None:
    with atheris.instrument_imports():
        from ml_runner.hyperparams import HyperparamError, validate_and_convert
        from ml_runner.inspect import parse_csv_header
        from ml_runner.params import ParamParseError, parse_param, parse_params
else:
    from ml_runner.hyperparams import HyperparamError, validate_and_convert
    from ml_runner.inspect import parse_csv_header
    from ml_runner.params import ParamParseError, parse_param, parse_params


def _fuzz_params(text: str) -> None:
    try:
        name, val = parse_param(text)
    except ParamParseError:
        return
    try:
        parsed = parse_params([text])
    except ParamParseError:
        return
    for family in ("logistic_regression", "random_forest", "linear_svc"):
        try:
            validate_and_convert(family, {name: val})
            validate_and_convert(family, parsed)
        except HyperparamError:
            pass


def _fuzz_csv_header(data: bytes) -> None:
    with tempfile.TemporaryDirectory() as tmp:
        csv_path = Path(tmp) / "fuzz.csv"
        csv_path.write_bytes(data)
        try:
            parse_csv_header(csv_path)
        except (ValueError, UnicodeDecodeError):
            pass


def TestOneInput(data: bytes) -> None:
    """Fuzz ml_runner parameter parsing, hyperparam validation, and CSV header inspection."""
    if not data:
        return
    mode = data[0] % 2
    payload = data[1:]
    if mode == 0:
        _fuzz_params(payload.decode("utf-8", errors="replace"))
    else:
        _fuzz_csv_header(payload)


def main() -> None:
    if atheris is None:
        raise RuntimeError("atheris is required to run the fuzzer")
    atheris.Setup(sys.argv, TestOneInput)
    atheris.Fuzz()


if __name__ == "__main__":
    main()
