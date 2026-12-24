"""The AI's and the tutor's part of what the phone carries with it (see phone_export.py).

`frontend/src/generated/ai.ts`: the providers and models of config/llm.yaml, the prompts of app/ai/prompts, the shapes the
answers must have, and the tutor's scenarios and rules, so the phone asks the same things the same way with a key of its
own. No key is ever read here. `frontend/tests/fixtures/speaking-cases.json`: how the computer scores what was said back,
for the phone's port (frontend/src/local/shadowing.ts) to match.
"""

from __future__ import annotations

import importlib.util
import json
import re
from pathlib import Path
from typing import Any

TASKS = ("lookup.context_gloss", "lookup.grammar", "tutor.chat", "tutor.postprocess")
PROMPTS = ("ping", "context_gloss", "grammar", "tutor_system", "tutor_rewrite", "tutor_review")


def _claude_api_version() -> str:
    """The API version the installed SDK speaks, read from its file: importing the SDK takes seconds."""
    spec = importlib.util.find_spec("anthropic")
    assert spec and spec.origin
    source = (Path(spec.origin).parent / "_constants.py").read_text(encoding="utf-8")
    found = re.search(r'ANTHROPIC_API_VERSION = "([^"]+)"', source)
    assert found, "the SDK keeps its API version somewhere else now"
    return found.group(1)


def ai() -> dict[str, Any]:
    from app.ai import anthropic_provider as claude
    from app.ai.config import load_ai_config
    from app.ai.gateway import json_schema, load_prompt
    from app.ai.providers import GeminiProvider
    from app.api.ai import Ping
    from app.config import ROOT
    from app.languages import registry
    from app.services import explain, grammar, tutor

    cfg = load_ai_config(ROOT)
    addresses = {"gemini": GeminiProvider.BASE, "anthropic": "https://api.anthropic.com"}
    prompts = {name: load_prompt(name) for name in PROMPTS}
    return {
        "providers": [
            {
                "id": name, "label": p.label, "kind": p.kind, "key_env": p.api_key_env, "key_url": p.key_url,
                "base_url": p.base_url or addresses.get(p.kind), "default_model": p.default_model, "models": p.models, "prices": p.prices,
            }
            for name, p in ((n, cfg.providers[n]) for n in cfg.choosable)
        ],
        "tasks": {
            name: {"tier": t.tier or "fast", "temperature": t.temperature, "thinking": t.thinking, "timeout": t.timeout}
            for name, t in ((n, cfg.tasks[n]) for n in TASKS)
        },
        "prompts": {n: {"version": p.version, "system": p.system, "user": p.user} for n, p in prompts.items()},
        "schemas": {
            "ping": json_schema(Ping), "context_gloss": json_schema(explain.ContextGloss),
            "grammar": json_schema(explain.GrammarBreakdown), "tutor_review": json_schema(tutor.TutorReview),
        },
        "claude": {
            "version": _claude_api_version(), "max_tokens": claude.MAX_TOKENS,
            "fallback_models": list(claude.FALLBACK_MODELS), "fallback_beta": claude.FALLBACK_BETA,
        },
        "tutor": {
            "min_coverage": tutor.MIN_COVERAGE, "kickoff": tutor.KICKOFF, "register": tutor.REGISTER, "max_words": tutor.MAX_WORDS,
            "scenarios": tutor.SCENARIOS,
        },
        # which sections of the grammar reference explain a point the tutor noted
        "grammar_tags": {
            s.code: [{"id": g["id"], "tags": g["tags"]} for g in grammar.reference(s.code)["sections"] if g["kind"] != "summary"]
            for s in registry.CATALOG if s.code in grammar.available()
        },
    }


SPOKEN = (
    ("de", "Ich rufe dich morgen an.", "ich rufe morgen an"),
    ("de", "Die Straße ist groß.", "die strasse ist gross"),
    ("de", "Das ist gut, oder?", "oder das ist gut"),
    ("es", "¿Dónde está el baño?", "donde esta el bano"),
    ("es", "Me llamo Ana.", "buenos días"),
    ("fr", "L'homme est déjà arrivé !", "l homme est déjà arrivé"),
    ("fr", "Il fait beau - très beau", "il fait très beau"),
    ("hi", "मैं कल आऊँगा।", "मैं कल आऊंगा"),
    ("bn", "আমি বাড়ি যাচ্ছি।", "আমি বাড়ি যাই"),
    ("ar", "أَهْلًا وَسَهْلًا", "اهلا وسهلا"),
    ("ru", "Он приедет ещё раз.", "он приедет еще раз"),
    ("ko", "저는 학생이에요.", "저는 학생이에요"),
    ("zh", "我明天去北京。", "我明天北京"),
    ("ja", "公園に行く。", "公園行く"),
)


def speaking_cases() -> list[dict[str, Any]]:
    from app.services.sentence_match import score
    from app.services.shadowing import word_diff

    return [
        {"lang": lang, "expected": line, "heard": heard, "diff": word_diff(lang, line, heard), "score": score(lang, line, heard)}
        for lang, line, heard in SPOKEN
    ]


def render_ai(header: str) -> str:
    body = json.dumps(ai(), ensure_ascii=False, indent=1)
    return header.format(source="app/ai (prompts, providers), config/llm.yaml, app/services/explain.py and tutor.py") + (
        "/* eslint-disable */\nexport const AI = " + body + ";\n"
    )
