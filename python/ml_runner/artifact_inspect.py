"""
Artifact Inspection Module for RunForge Phase 2.2.2

Read-only inspection of trained model artifacts (model.pkl).
Extracts structural information only - no learned values, no mutations.

This module:
- Loads model.pkl safely (read-only)
- Validates it is an sklearn Pipeline
- Extracts pipeline structure (step names, types, modules)
- Outputs schema-compliant inspection JSON
"""

import json
import pickle
from pathlib import Path
from typing import Any, Dict, List

# Known preprocessing step types (class names)
PREPROCESSING_TYPES = frozenset([
    "StandardScaler",
    "MinMaxScaler",
    "MaxAbsScaler",
    "RobustScaler",
    "Normalizer",
    "Binarizer",
    "PolynomialFeatures",
    "OneHotEncoder",
    "OrdinalEncoder",
    "LabelEncoder",
    "LabelBinarizer",
    "MultiLabelBinarizer",
    "KBinsDiscretizer",
    "FunctionTransformer",
    "PowerTransformer",
    "QuantileTransformer",
    "SplineTransformer",
    "SimpleImputer",
    "KNNImputer",
    "IterativeImputer",
    "MissingIndicator",
    "PCA",
    "TruncatedSVD",
    "SelectKBest",
    "SelectPercentile",
    "VarianceThreshold",
    "RFE",
    "RFECV",
    "SelectFromModel",
    "ColumnTransformer",
    "FeatureUnion",
])

SCHEMA_VERSION = "0.2.2.2"


class ArtifactLoadError(Exception):
    """Raised when artifact cannot be loaded or is invalid."""
    pass


class NotAPipelineError(ArtifactLoadError):
    """Raised when loaded artifact is not an sklearn Pipeline."""
    pass


_ALLOWED_BUILTINS = frozenset({
    "bool",
    "bytearray",
    "bytes",
    "complex",
    "dict",
    "float",
    "frozenset",
    "int",
    "list",
    "object",
    "range",
    "set",
    "slice",
    "str",
    "tuple",
})

_ALLOWED_NUMPY_TOP = frozenset({
    "bool_",
    "bytes_",
    "complex64",
    "complex128",
    "dtype",
    "float16",
    "float32",
    "float64",
    "int8",
    "int16",
    "int32",
    "int64",
    "matrix",
    "ndarray",
    "object_",
    "str_",
    "uint8",
    "uint16",
    "uint32",
    "uint64",
    "void",
})

_ALLOWED_NUMPY_MULTIARRAY = frozenset({
    "_reconstruct",
    "dtype",
    "ndarray",
    "scalar",
})

_ALLOWED_NUMPY_NUMERIC = frozenset({
    "_frombuffer",
})

_ALLOWED_NUMPY_RANDOM = frozenset({
    "MT19937",
    "PCG64",
    "PCG64DXSM",
    "Philox",
    "RandomState",
    "SFC64",
    "__bit_generator_ctor",
    "__generator_ctor",
    "__randomstate_ctor",
})

_ALLOWED_COLLECTIONS = frozenset({
    "OrderedDict",
    "defaultdict",
    "deque",
})

_ALLOWED_SCIPY_SPARSE = frozenset({
    "bsr_array",
    "bsr_matrix",
    "coo_array",
    "coo_matrix",
    "csc_array",
    "csc_matrix",
    "csr_array",
    "csr_matrix",
    "dia_array",
    "dia_matrix",
    "dok_array",
    "dok_matrix",
    "lil_array",
    "lil_matrix",
})

_BLOCKED_ATTR_NAMES = frozenset({
    "eval",
    "exec",
    "compile",
    "getattr",
    "import_module",
    "open",
    "popen",
    "setattr",
    "system",
})


class RestrictedPipelineUnpickler(pickle.Unpickler):
    """Restricted unpickler that only resolves safe sklearn/numpy data types.

    Refuses arbitrary Python callables (e.g. os.system, subprocess.Popen,
    builtins.eval/exec/__import__) before any object reduction runs.
    """

    def find_class(self, module: str, name: str) -> Any:
        if not isinstance(module, str) or not isinstance(name, str):
            raise pickle.UnpicklingError(f"Disallowed pickle global: {module!r}.{name!r}")

        if module == "builtins":
            if name in _ALLOWED_BUILTINS:
                return super().find_class(module, name)
            raise pickle.UnpicklingError(f"Disallowed pickle global: {module}.{name}")

        if module in {"copyreg", "copy_reg"} and name == "_reconstructor":
            return super().find_class(module, name)

        if module in {"_codecs", "codecs"} and name == "encode":
            return super().find_class(module, name)

        if module == "collections" and name in _ALLOWED_COLLECTIONS:
            return super().find_class(module, name)

        if module == "numpy" and name in _ALLOWED_NUMPY_TOP:
            return super().find_class(module, name)

        if module in {"numpy._core.multiarray", "numpy.core.multiarray"} and name in _ALLOWED_NUMPY_MULTIARRAY:
            return super().find_class(module, name)

        if module in {"numpy._core.numeric", "numpy.core.numeric"} and name in _ALLOWED_NUMPY_NUMERIC:
            return super().find_class(module, name)

        if module.startswith("numpy.random.") and name in _ALLOWED_NUMPY_RANDOM:
            return super().find_class(module, name)

        if module.startswith("scipy.sparse.") and name in _ALLOWED_SCIPY_SPARSE:
            return super().find_class(module, name)

        if (
            module.startswith("sklearn.")
            and not name.startswith("__")
            and name not in _BLOCKED_ATTR_NAMES
        ):
            return super().find_class(module, name)

        raise pickle.UnpicklingError(f"Disallowed pickle global: {module}.{name}")


def load_artifact(artifact_path: Path) -> Any:
    """
    Load a model artifact from disk (read-only) using RestrictedPipelineUnpickler.

    Args:
        artifact_path: Path to the model.pkl file

    Returns:
        The loaded Python object (expected to be an sklearn Pipeline)

    Raises:
        ArtifactLoadError: If file cannot be read or contains disallowed pickle globals
        FileNotFoundError: If file does not exist
    """
    if not artifact_path.exists():
        raise FileNotFoundError(f"Artifact not found: {artifact_path}")

    try:
        with open(artifact_path, "rb") as f:
            return RestrictedPipelineUnpickler(f).load()
    except Exception as e:
        raise ArtifactLoadError(f"Failed to load artifact: {e}") from e


def validate_is_pipeline(obj: Any) -> None:
    """
    Validate that an object is an sklearn Pipeline.

    Args:
        obj: The loaded artifact

    Raises:
        NotAPipelineError: If object is not a Pipeline
    """
    # Check class name and module to avoid import dependency
    class_name = obj.__class__.__name__
    module_name = obj.__class__.__module__

    if class_name != "Pipeline":
        raise NotAPipelineError(
            f"Expected sklearn Pipeline, got {class_name} "
            f"from module {module_name}"
        )

    if not module_name.startswith("sklearn"):
        raise NotAPipelineError(
            f"Expected sklearn Pipeline, got {class_name} "
            f"from non-sklearn module {module_name}"
        )


def extract_pipeline_structure(pipeline: Any) -> List[Dict[str, str]]:
    """
    Extract structural information from a pipeline.

    Returns ordered list of steps with name, type, and module.
    Does NOT extract learned values (coefficients, weights, etc.).

    Args:
        pipeline: An sklearn Pipeline object

    Returns:
        List of step dictionaries with keys: name, type, module
    """
    steps = []

    # Pipeline.steps is a list of (name, estimator) tuples
    for step_name, estimator in pipeline.steps:
        step_info = {
            "name": step_name,
            "type": estimator.__class__.__name__,
            "module": estimator.__class__.__module__,
        }
        steps.append(step_info)

    return steps


def has_preprocessing_steps(steps: List[Dict[str, str]]) -> bool:
    """
    Check if any pipeline step is a preprocessing step.

    Args:
        steps: List of step dictionaries from extract_pipeline_structure

    Returns:
        True if at least one step is a known preprocessing type
    """
    for step in steps:
        if step["type"] in PREPROCESSING_TYPES:
            return True
    return False


def inspect_artifact(artifact_path: Path, base_path: Path = None) -> Dict[str, Any]:
    """
    Perform read-only inspection of a model artifact.

    Args:
        artifact_path: Path to the model.pkl file
        base_path: Optional base path for computing relative artifact_path.
                   If not provided, uses artifact_path.name only.

    Returns:
        Schema-compliant inspection dictionary

    Raises:
        ArtifactLoadError: If artifact cannot be loaded
        NotAPipelineError: If artifact is not an sklearn Pipeline
    """
    # Load artifact
    obj = load_artifact(artifact_path)

    # Validate type
    validate_is_pipeline(obj)

    # Extract structure
    steps = extract_pipeline_structure(obj)

    # Compute relative path
    if base_path is not None:
        try:
            rel_path = artifact_path.relative_to(base_path)
            artifact_rel = str(rel_path).replace("\\", "/")
        except ValueError:
            # Not relative, use name only
            artifact_rel = artifact_path.name
    else:
        artifact_rel = artifact_path.name

    # Build inspection result
    result = {
        "schema_version": SCHEMA_VERSION,
        "artifact_path": artifact_rel,
        "pipeline_steps": steps,
        "has_preprocessing": has_preprocessing_steps(steps),
        "step_count": len(steps),
    }

    return result


def write_inspection_json(result: Dict[str, Any], output_path: Path = None) -> str:
    """
    Serialize inspection result to canonical JSON.

    Deterministic output:
    - Sorted keys
    - Stable separators (", " and ": ")
    - 2-space indentation
    - Trailing newline

    Args:
        result: Inspection dictionary from inspect_artifact
        output_path: Optional path to write JSON file. If None, returns string only.

    Returns:
        JSON string representation
    """
    json_str = json.dumps(
        result,
        indent=2,
        sort_keys=True,
        separators=(", ", ": "),
        ensure_ascii=False,
    ) + "\n"

    if output_path is not None:
        with open(output_path, "w", encoding="utf-8") as f:
            f.write(json_str)

    return json_str
