"""Single audit-logging hook wired to every pipeline node. `with_audit` wraps a node
function at graph-construction time (see graph.py) so every node's input/output state
keys are written to `audit_trail` automatically — one central point, impossible to
forget when a new module is added, rather than each module remembering to make its
own audit-write call.
"""
from __future__ import annotations

import uuid
from datetime import datetime, timezone
from typing import Callable

from backend.datastore import repository
from backend.models.enrichment import AuditTrailEntry
from backend.models.pipeline_state import PipelineState


def with_audit(node_name: str, node_fn: Callable[[PipelineState], dict]) -> Callable[[PipelineState], dict]:
    def wrapped(state: PipelineState) -> dict:
        input_keys = sorted(k for k, v in state.items() if v not in (None, [], {}))
        result = node_fn(state)
        repository.insert_audit_entry(AuditTrailEntry(
            audit_id=f"AUD-{uuid.uuid4().hex[:12].upper()}",
            case_id=state["case_id"],
            node_name=node_name,
            input_state_keys=input_keys,
            output_state_keys=sorted(result.keys()),
            details={},
            timestamp=datetime.now(timezone.utc),
        ))
        return result

    wrapped.__name__ = f"audited_{node_name}"
    return wrapped
