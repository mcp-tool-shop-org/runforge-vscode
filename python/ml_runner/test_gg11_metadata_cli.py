"""GG11 regression tests for ml_runner metadata CLI default directory and run.json resolution."""

import json
from pathlib import Path

from ml_runner.metadata import run_metadata_command


def test_metadata_cli_reads_canonical_ml_outputs_by_default(tmp_path: Path, monkeypatch, capsys) -> None:
    outputs_dir = tmp_path / ".ml" / "outputs"
    run_id = "20270102-060000-abcd1234"
    run_dir = outputs_dir / "runs" / run_id
    run_dir.mkdir(parents=True)

    run_meta = {
        "run_id": run_id,
        "schema_version": "run.v0.3.6",
        "metrics": {"accuracy": 0.91},
    }
    (run_dir / "run.json").write_text(json.dumps(run_meta), encoding="utf-8")
    index_doc = {
        "schema_version": "1.0.0",
        "runs": [
            {
                "run_id": run_id,
                "created_at": "2027-01-02T06:00:00Z",
                "name": "canonical-run",
                "preset_id": "std-train",
                "status": "succeeded",
                "summary": {"accuracy": 0.91},
                "run_dir": f".ml/outputs/runs/{run_id}",
                "dataset_fingerprint_sha256": "0" * 64,
                "label_column": "label",
                "model_pkl": f".ml/outputs/runs/{run_id}/model.pkl",
            }
        ],
    }
    (outputs_dir / "index.json").write_text(json.dumps(index_doc), encoding="utf-8")

    monkeypatch.chdir(tmp_path)
    rc = run_metadata_command(["--latest"])
    assert rc == 0
    loaded = json.loads(capsys.readouterr().out)
    assert loaded["run_id"] == run_id
    assert loaded["metrics"]["accuracy"] == 0.91


def test_metadata_cli_reads_explicit_canonical_and_legacy_dirs(tmp_path: Path, capsys) -> None:
    # 1. Explicit canonical `.ml/outputs` dir with workspace-relative run_dir
    outputs_dir = tmp_path / ".ml" / "outputs"
    run_id = "20270102-061000-11223344"
    run_dir = outputs_dir / "runs" / run_id
    run_dir.mkdir(parents=True)
    (run_dir / "run.json").write_text(json.dumps({"run_id": run_id, "source": "canonical"}), encoding="utf-8")
    (outputs_dir / "index.json").write_text(
        json.dumps({"schema_version": "1.0.0", "runs": [{"run_id": run_id, "run_dir": f".ml/outputs/runs/{run_id}"}]}),
        encoding="utf-8",
    )

    rc = run_metadata_command(["--run-id", run_id, "--runforge-dir", str(outputs_dir)])
    assert rc == 0
    assert json.loads(capsys.readouterr().out)["source"] == "canonical"

    # 2. Legacy `.runforge` dir with run_dir pointing directly to run.json
    legacy_dir = tmp_path / ".runforge"
    legacy_run = legacy_dir / "runs" / "legacy-1"
    legacy_run.mkdir(parents=True)
    (legacy_run / "run.json").write_text(json.dumps({"run_id": "legacy-1", "source": "legacy"}), encoding="utf-8")
    (legacy_dir / "index.json").write_text(
        json.dumps({"schema_version": "1.0.0", "runs": [{"run_id": "legacy-1", "run_dir": "runs/legacy-1/run.json"}]}),
        encoding="utf-8",
    )

    rc_legacy = run_metadata_command(["--run-id", "legacy-1", "--runforge-dir", str(legacy_dir)])
    assert rc_legacy == 0
    assert json.loads(capsys.readouterr().out)["source"] == "legacy"
