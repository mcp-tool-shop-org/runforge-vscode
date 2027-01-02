"""Header parity for inspection and interpretability, without training."""

import hashlib
from codecs import BOM_UTF8

import pytest

from .feature_importance import get_feature_names_from_csv_header
from .inspect import inspect_dataset


@pytest.fixture(params=[b"", BOM_UTF8, BOM_UTF8 * 2], ids=["plain", "bom", "repeated-bom"])
def prefix(request):
    return request.param


@pytest.fixture(
    params=[
        (["label", "height", "width"], "label"),
        (["café", "label", "width"], "label"),
        (["target", "width", "a\ufeffb"], "target"),
    ],
)
def tiny_csv(tmp_path, prefix, request):
    columns, label = request.param
    path = tmp_path / "tiny.csv"
    raw = prefix + (" " + " , ".join(columns) + " \r\n1,2,3\r\n\r\n0,4,5\r\n").encode("utf-8")
    path.write_bytes(raw)
    return path, raw, columns, label


def test_inspection_uses_clean_names_and_raw_fingerprint(tiny_csv):
    path, raw, columns, label = tiny_csv
    result = inspect_dataset(str(path), label)
    assert result["columns"] == columns
    assert result["label_present"] is True
    assert result["num_rows"] == 2
    assert result["num_features_excluding_label"] == 2
    assert result["fingerprint_sha256"] == hashlib.sha256(raw).hexdigest()
    assert path.read_bytes() == raw


def test_interpretability_omits_label_and_preserves_feature_order(tiny_csv):
    path, raw, columns, label = tiny_csv
    assert get_feature_names_from_csv_header(path, label) == [col for col in columns if col != label]
    assert path.read_bytes() == raw
