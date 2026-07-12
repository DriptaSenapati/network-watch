"""Single shared OpenAI client wrapper. Two call sites (copilot, ai_risk_assessment)
previously each hand-rolled an identical "read OPENAI_API_KEY, lazily import openai,
return None on any failure" pattern — centralized here so it exists exactly once.

Model selection is env-overridable (AI_RISK_MODEL) but temperature for the risk
decision is intentionally NOT configurable — the decision must be reproducible, so
it is hardcoded to 0.0 in complete_structured().
"""
from __future__ import annotations

import os
from typing import Optional, Type, TypeVar

from pydantic import BaseModel

DEFAULT_MODEL = os.environ.get("AI_RISK_MODEL", "gpt-4o-mini")

M = TypeVar("M", bound=BaseModel)


def get_openai_client():
    """Returns an OpenAI client if OPENAI_API_KEY is configured, else None. Every
    caller must treat None as "no LLM available, use the deterministic fallback" —
    never raise here.
    """
    api_key = os.environ.get("OPENAI_API_KEY")
    if not api_key:
        return None
    from openai import OpenAI

    return OpenAI(api_key=api_key)


def complete_structured(
    client,
    system_prompt: str,
    user_prompt: str,
    response_model: Type[M],
    model: str = DEFAULT_MODEL,
) -> M:
    """Temperature is always 0 — this is the risk-decision call, it must be
    reproducible given the same case dossier. Raises on any failure; callers decide
    whether to fall back (they must, since this call can fail for reasons unrelated
    to the case data — rate limits, schema drift, etc.).
    """
    completion = client.chat.completions.parse(
        model=model,
        temperature=0.0,
        messages=[
            {"role": "system", "content": system_prompt},
            {"role": "user", "content": user_prompt},
        ],
        response_format=response_model,
    )
    parsed = completion.choices[0].message.parsed
    if parsed is None:
        raise ValueError("LLM response did not parse against the expected schema")
    return parsed
