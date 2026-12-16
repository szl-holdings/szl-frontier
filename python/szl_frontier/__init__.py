"""SZL frontier intelligence control plane."""

from importlib.metadata import PackageNotFoundError
from importlib.metadata import version as package_version
from pathlib import Path

from .catalog import Catalog, CatalogLoader
from .engine import FrontierEngine
from .policy import MaterialityPolicy
from .refinement import (
    AlloyRefinementEngine,
    AuditFinding,
    ModelIdentity,
    PublicStep,
    RefinementBoundaryError,
    RefinementPolicy,
    RepairProposal,
    SolutionCandidate,
)
from .refinement_eval import (
    BenchmarkCase,
    CaseObservation,
    ExactMatchGrader,
    RefinementEvaluator,
)

__all__ = [
    "AlloyRefinementEngine",
    "AuditFinding",
    "BenchmarkCase",
    "CaseObservation",
    "Catalog",
    "CatalogLoader",
    "ExactMatchGrader",
    "FrontierEngine",
    "MaterialityPolicy",
    "ModelIdentity",
    "PublicStep",
    "RefinementBoundaryError",
    "RefinementEvaluator",
    "RefinementPolicy",
    "RepairProposal",
    "SolutionCandidate",
]


def _source_project_version() -> str | None:
    project_file = Path(__file__).resolve().parents[2] / "pyproject.toml"
    try:
        for line in project_file.read_text(encoding="utf-8").splitlines():
            if line.startswith("version = "):
                return line.split('"')[1]
    except (OSError, IndexError):
        return None
    return None


source_version = _source_project_version()
if source_version is not None:
    __version__ = source_version
else:
    try:
        __version__ = package_version("szl-frontier-control-plane")
    except PackageNotFoundError:
        __version__ = "0+unknown"
