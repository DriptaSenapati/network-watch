"""Re-export of the shared PipelineState — the single source of truth lives in
models/pipeline_state.py so it can be imported without pulling in LangGraph.
"""
from __future__ import annotations

from backend.models.pipeline_state import PipelineState

__all__ = ["PipelineState"]
