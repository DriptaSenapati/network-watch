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

DEFAULT_MODEL = os.environ.get("AI_RISK_MODEL", "gpt-5.4")
EMBEDDING_MODEL = os.environ.get("AI_EMBEDDING_MODEL", "text-embedding-3-small")

M = TypeVar("M", bound=BaseModel)


def effective_temperature(model: str = DEFAULT_MODEL) -> float:
    """The temperature complete_structured actually runs at for this model: 0.0
    where an explicit temperature is accepted, 1.0 (the fixed model default) for
    GPT-5-family models that reject the parameter. Callers persisting a
    temperature on AIRecommendation must use this, not a hardcoded 0.0."""
    return 1.0 if model.startswith("gpt-5") else 0.0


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
    """Temperature is pinned to 0 wherever the model accepts it — this is the
    risk-decision call, it must be reproducible given the same case dossier.
    GPT-5-family models reject an explicit temperature (they only run at their
    default), so for those the parameter is omitted rather than letting the call
    fail into the deterministic fallback. Raises on any failure; callers decide
    whether to fall back (they must, since this call can fail for reasons unrelated
    to the case data — rate limits, schema drift, etc.).
    """
    kwargs: dict = {}
    if not model.startswith("gpt-5"):
        kwargs["temperature"] = 0.0
    completion = client.chat.completions.parse(
        model=model,
        messages=[
            {"role": "system", "content": system_prompt},
            {"role": "user", "content": user_prompt},
        ],
        response_format=response_model,
        **kwargs,
    )
    parsed = completion.choices[0].message.parsed
    if parsed is None:
        raise ValueError("LLM response did not parse against the expected schema")
    return parsed


def embed_texts(client, texts: list[str]) -> Optional[list[list[float]]]:
    """Returns one embedding vector per input text (single batched request), or
    None on any failure (rate limit, network, unsupported model). Callers must
    treat None as "no embeddings available, use the deterministic fallback
    retrieval" — never raise. Used by the copilot's RAG retrieval step, not the
    risk-decision path.
    """
    try:
        response = client.embeddings.create(model=EMBEDDING_MODEL, input=texts)
        return [item.embedding for item in response.data]
    except Exception:
        return None
