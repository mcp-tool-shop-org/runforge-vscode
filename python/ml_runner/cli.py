"""
CLI argument parsing for ml_runner

Phase 2.2.1 adds:
- inspect: Dataset inspection (pre-run validation)
- metadata: View run metadata

Phase 2.2.2 adds:
- inspect-artifact: Read-only pipeline inspection

Phase 3.1 adds:
- --model: Explicit model selection for training

Phase 3.2 adds:
- --param: Explicit hyperparameter setting (repeatable)
- --profile: Named training profile selection
"""

import argparse
import sys
from pathlib import Path
from typing import Optional, List
from .runner import run_training
from .inspect import run_inspect_command
from .metadata import run_metadata_command
from .artifact_inspect import (
    inspect_artifact,
    write_inspection_json,
    ArtifactLoadError,
    NotAPipelineError,
)
from .params import parse_params, ParamParseError


def main() -> int:
    """Main CLI entry point."""
    parser = argparse.ArgumentParser(
        prog="ml_runner",
        description="RunForge Training Runner",
    )

    subparsers = parser.add_subparsers(dest="command", required=True)

    # train command
    train_parser = subparsers.add_parser("train", help="Run training")
    train_parser.add_argument(
        "--preset",
        required=True,
        choices=["std-train", "hq-train"],
        help="Training preset ID",
    )
    train_parser.add_argument(
        "--out",
        required=True,
        help="Output directory for run artifacts",
    )
    train_parser.add_argument(
        "--seed",
        type=int,
        default=None,
        help="Random seed (optional)",
    )
    train_parser.add_argument(
        "--device",
        required=True,
        choices=["cuda", "cpu"],
        help="Device to use for training (extension decides, runner must respect)",
    )
    # Phase 3.1: Model selection
    train_parser.add_argument(
        "--model",
        choices=["logistic_regression", "random_forest", "linear_svc"],
        default="logistic_regression",
        help="Model family to use (default: logistic_regression)",
    )
    # Phase 3.2: Hyperparameters
    train_parser.add_argument(
        "--param",
        action="append",
        default=[],
        metavar="NAME=VALUE",
        help="Set hyperparameter (repeatable, e.g., --param C=1.0 --param max_iter=200)",
    )
    # Phase 3.2: Training profiles
    train_parser.add_argument(
        "--profile",
        default=None,
        help="Named training profile (e.g., default, fast, thorough)",
    )
    # iter #5a: User-facing run name, passed via spawnRunner from TS.
    # Threaded into the canonical IndexEntry written to
    # `.ml/outputs/index.json`. Empty -> falls back to run_id.
    train_parser.add_argument(
        "--name",
        required=False,
        type=str,
        default="",
        help="User-facing run name (lands in index.json; defaults to run_id when empty)",
    )

    # inspect command (Phase 2.2.1)
    inspect_parser = subparsers.add_parser(
        "inspect",
        help="Inspect dataset without training"
    )
    inspect_parser.add_argument(
        "--dataset",
        required=True,
        help="Path to CSV dataset"
    )
    inspect_parser.add_argument(
        "--label",
        default="label",
        help="Expected label column name (default: label)"
    )

    # inspect-artifact command (Phase 2.2.2)
    inspect_artifact_parser = subparsers.add_parser(
        "inspect-artifact",
        help="Inspect model artifact (read-only)"
    )
    inspect_artifact_parser.add_argument(
        "--artifact",
        required=True,
        help="Path to model.pkl file"
    )
    inspect_artifact_parser.add_argument(
        "--base-path",
        default=None,
        help="Base path for computing relative artifact path (optional)"
    )

    # metadata command (Phase 2.2.1)
    metadata_parser = subparsers.add_parser(
        "metadata",
        help="View or export run metadata"
    )
    metadata_group = metadata_parser.add_mutually_exclusive_group(required=True)
    metadata_group.add_argument(
        "--latest",
        action="store_true",
        help="Show metadata for the latest run"
    )
    metadata_group.add_argument(
        "--run-id",
        help="Show metadata for a specific run ID"
    )
    metadata_parser.add_argument(
        "--runforge-dir",
        default=None,
        help="Path to outputs/index directory (default: .ml/outputs, falls back to .runforge)"
    )

    args = parser.parse_args()

    if args.command == "train":
        try:
            # Phase 3.2: Parse hyperparameters
            try:
                params = parse_params(args.param) if args.param else {}
            except ParamParseError as e:
                print(f"ERROR: {e}", file=sys.stderr)
                return 1

            run_training(
                preset_id=args.preset,
                out_dir=args.out,
                seed=args.seed,
                device=args.device,
                model_family=args.model,
                cli_params=params if params else None,
                profile_name=args.profile,
                name=args.name,
            )
            return 0
        except Exception as e:
            print(f"ERROR: {e}", file=sys.stderr)
            return 1

    elif args.command == "inspect":
        return run_inspect_command(["--dataset", args.dataset, "--label", args.label])

    elif args.command == "inspect-artifact":
        return run_inspect_artifact_command(args.artifact, args.base_path)

    elif args.command == "metadata":
        meta_args = ["--latest"] if args.latest else ["--run-id", args.run_id]
        if args.runforge_dir is not None:
            meta_args.extend(["--runforge-dir", args.runforge_dir])
        return run_metadata_command(meta_args)

    return 0


def run_inspect_artifact_command(artifact_path: str, base_path: Optional[str]) -> int:
    """
    Execute inspect-artifact command.

    Outputs inspection JSON to stdout. Exit non-zero on error.
    No side effects, no provenance writes.

    Args:
        artifact_path: Path to model.pkl file
        base_path: Optional base path for relative path computation

    Returns:
        0 on success, 1 on error
    """
    try:
        artifact = Path(artifact_path)
        base = Path(base_path) if base_path else None

        result = inspect_artifact(artifact, base_path=base)
        json_str = write_inspection_json(result)

        # Output to stdout (no file write, no provenance)
        print(json_str, end="")

        return 0

    except FileNotFoundError as e:
        print(f"ERROR: {e}", file=sys.stderr)
        return 1

    except NotAPipelineError as e:
        print(f"ERROR: {e}", file=sys.stderr)
        return 1

    except ArtifactLoadError as e:
        print(f"ERROR: {e}", file=sys.stderr)
        return 1

    except Exception as e:
        print(f"ERROR: Unexpected error: {e}", file=sys.stderr)
        return 1
