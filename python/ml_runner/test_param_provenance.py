"""Round-trip validated parameters through synthetic run metadata."""

from ml_runner.hyperparams import validate_and_convert
from ml_runner.metadata import create_run_metadata, read_run_metadata, write_run_metadata
from ml_runner.resolver import get_param_provenance, resolve_config


def _round_trip(tmp_path, config, typed_values):
    metadata = create_run_metadata(
        run_id="synthetic",
        dataset_path="example.csv",
        dataset_fingerprint="0" * 64,
        label_column="label",
        num_samples=2,
        num_features=1,
        dropped_rows=0,
        accuracy=0.5,
        model_pkl_path="artifacts/model.pkl",
        model_family=config.model_family,
        profile_name=config.profile_name,
        profile_version=config.profile_version,
        expanded_parameters_hash=config.expanded_parameters_hash,
        hyperparameters=get_param_provenance(config, typed_values=typed_values),
        metrics_v1_schema_version="1.0",
        metrics_v1_profile="classification",
        metrics_v1_artifact_path="metrics.v1.json",
    )
    write_run_metadata(metadata, tmp_path)
    return read_run_metadata(tmp_path)


def test_cli_override_records_training_types_and_preserves_raw_debug_values(tmp_path):
    cli = {"warm_start": "false", "solver": "lbfgs", "max_iter": "75", "C": "0.25"}
    config = resolve_config("logistic_regression", cli, profile_name="fast")
    raw = get_param_provenance(config)
    typed = validate_and_convert(config.model_family, cli)

    saved = _round_trip(tmp_path, config, typed)

    assert saved["hyperparameters"] == [
        {"name": "C", "value": 0.25, "source": "cli"},
        {"name": "max_iter", "value": 75, "source": "cli"},
        {"name": "solver", "value": "lbfgs", "source": "cli"},
        {"name": "warm_start", "value": False, "source": "cli"},
    ]
    assert type(saved["hyperparameters"][1]["value"]) is int
    assert saved["hyperparameters"][3]["value"] is False
    assert get_param_provenance(config) == raw
    assert {item["name"]: item["value"] for item in raw} == cli


def test_cli_null_preserves_other_profile_values_and_profile_identity(tmp_path):
    cli = {"max_depth": "None"}
    config = resolve_config("logistic_regression", cli, profile_name="thorough")
    typed = validate_and_convert(config.model_family, cli)
    typed["n_estimators"] = config.hyperparameters["n_estimators"]

    saved = _round_trip(tmp_path, config, typed)

    assert saved["hyperparameters"] == [
        {"name": "max_depth", "value": None, "source": "cli"},
        {"name": "n_estimators", "value": 200, "source": "profile"},
    ]
    assert saved["profile_name"] == "thorough"
    assert saved["profile_version"] == config.profile_version
    assert saved["expanded_parameters_hash"] == config.expanded_parameters_hash


def test_no_parameters_still_omits_metadata_field(tmp_path):
    saved = _round_trip(tmp_path, resolve_config("logistic_regression"), {})
    assert "hyperparameters" not in saved


def test_runner_records_the_values_passed_to_training(tmp_path, monkeypatch):
    from types import SimpleNamespace

    from ml_runner import runner

    csv_path = tmp_path / "synthetic.csv"
    csv_path.write_text("feature,label\n1,0\n2,1\n3,0\n4,1\n", encoding="utf-8")
    out_dir = tmp_path / "output"
    monkeypatch.setenv("RUNFORGE_DATASET", str(csv_path))
    monkeypatch.setattr(runner, "_find_workspace_outputs_dir", lambda path: None)
    monkeypatch.setattr(runner, "_register_sigterm_handler", lambda ctx: None)
    monkeypatch.setattr(runner, "_unregister_sigterm_handler", lambda ctx: None)

    captured = {}

    def capture_training_inputs(*, X, y, hyperparams, **kwargs):
        captured.update(hyperparams)
        return runner.TrainResult(pipeline=None, accuracy=0.5, X_val=X, y_val=y)

    def inert_metrics(**kwargs):
        return {"schema_version": "metrics.v1", "metrics_profile": "classification.base.v1"}

    def no_artifact(**kwargs):
        return SimpleNamespace(success=False, diagnostic=None)

    monkeypatch.setattr(runner, "train_model", capture_training_inputs)
    monkeypatch.setattr(runner, "compute_metrics_v1", inert_metrics)
    monkeypatch.setattr(runner, "extract_feature_importance", no_artifact)
    monkeypatch.setattr(runner, "extract_linear_coefficients", no_artifact)

    runner.run_training(
        preset_id="std-train",
        out_dir=str(out_dir),
        seed=42,
        device="cpu",
        model_family="logistic_regression",
        profile_name="fast",
        cli_params={"max_iter": "75", "warm_start": "false", "C": "0.25"},
    )

    assert captured == {"C": 0.25, "max_iter": 75, "warm_start": False}
    saved = read_run_metadata(out_dir)["hyperparameters"]
    assert saved == [
        {"name": name, "value": captured[name], "source": "cli"}
        for name in sorted(captured)
    ]
    assert isinstance(saved[0]["value"], float)
    assert type(saved[1]["value"]) is int
    assert saved[2]["value"] is False
