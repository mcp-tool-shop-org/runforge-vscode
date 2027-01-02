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
