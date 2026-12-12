"""SZL frontier intelligence control plane."""

from importlib.metadata import PackageNotFoundError
from importlib.metadata import version as package_version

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

try:
    __version__ = package_version("szl-frontier-control-plane")
except PackageNotFoundError:
    __version__ = "0.6.1"
