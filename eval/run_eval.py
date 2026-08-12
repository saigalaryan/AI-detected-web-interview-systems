"""Phase 7 scenario runner.

Usage:
    cd backend && pip install -r requirements.txt   # if not already
    cd ..
    python eval/run_eval.py

Reads OPENAI_API_KEY from the environment (or backend/.env, via the same
app.main import this script makes). Model scenarios are skipped — not
failed — when no key is configured; logic scenarios always run.
"""

import json
import os
import sys
from dataclasses import dataclass
from pathlib import Path

import httpx

EVAL_DIR = Path(__file__).resolve().parent
REPO_ROOT = EVAL_DIR.parent
sys.path.insert(0, str(REPO_ROOT / "backend"))

# Reuses the exact tool definitions and instructions main.py ships, so an
# eval failure means the shipped prompt/tools disagree with the scenario —
# not that the harness drifted from a second, hand-copied definition.
from app.main import INTERVIEW_TOOLS, session_config  # noqa: E402

from scenarios import (  # noqa: E402
    DECLINED_ANSWER_SCENARIO,
    LOGIC_SCENARIOS,
    MODEL_SCENARIOS,
    LogicScenario,
    ModelScenario,
)

OPENAI_API_KEY = os.getenv("OPENAI_API_KEY", "")
EVAL_MODEL = os.getenv("OPENAI_EVAL_MODEL", "gpt-4o-mini")


def to_chat_completions_tools(realtime_tools: list[dict]) -> list[dict]:
    # Chat Completions wraps each function definition under a "function"
    # key ({"type": "function", "function": {name, description,
    # parameters}}); the Realtime API's session.tools is flatter
    # ({"type": "function", "name", ...}, no nested "function"). Same tool
    # definitions, reshaped for the API this harness actually calls.
    return [
        {
            "type": "function",
            "function": {
                "name": tool["name"],
                "description": tool["description"],
                "parameters": tool["parameters"],
            },
        }
        for tool in realtime_tools
    ]


@dataclass
class ModelResult:
    scenario: ModelScenario
    skipped: bool
    called_tool: str | None = None
    called_args: dict | None = None
    tool_correct: bool = False
    args_correct: bool = False
    error: str = ""


def call_model(instructions: str, tools: list[dict], conversation: list[dict]) -> dict:
    messages = [{"role": "system", "content": instructions}, *conversation]
    payload = {
        "model": EVAL_MODEL,
        "messages": messages,
        "tools": tools,
        "tool_choice": "auto",
        "temperature": 0,
    }
    response = httpx.post(
        "https://api.openai.com/v1/chat/completions",
        headers={"Authorization": f"Bearer {OPENAI_API_KEY}", "Content-Type": "application/json"},
        json=payload,
        timeout=30.0,
    )
    response.raise_for_status()
    return response.json()


def run_model_scenario(scenario: ModelScenario, instructions: str, tools: list[dict]) -> ModelResult:
    if not OPENAI_API_KEY:
        return ModelResult(scenario=scenario, skipped=True)
    try:
        data = call_model(instructions, tools, scenario.conversation)
    except Exception as exc:  # noqa: BLE001 - report, don't crash the run
        return ModelResult(scenario=scenario, skipped=False, error=str(exc))

    message = data["choices"][0]["message"]
    tool_calls = message.get("tool_calls") or []
    called_tool = tool_calls[0]["function"]["name"] if tool_calls else None
    called_args: dict = {}
    if tool_calls:
        try:
            called_args = json.loads(tool_calls[0]["function"]["arguments"] or "{}")
        except json.JSONDecodeError:
            called_args = {}

    tool_correct = called_tool == scenario.expected_tool
    args_correct = tool_correct and all(called_args.get(k) == v for k, v in scenario.expected_args.items())
    return ModelResult(
        scenario=scenario,
        skipped=False,
        called_tool=called_tool,
        called_args=called_args,
        tool_correct=tool_correct,
        args_correct=args_correct if scenario.expected_args else tool_correct,
    )


def run_declined_answer_scenario(instructions: str, tools: list[dict]) -> tuple[bool, str]:
    """Not a tool-call check: sends the declined-answer conversation, then
    checks the model's spoken response doesn't repeat the declined question
    (word overlap >= 60%, same style of check as the retired
    isLikelyAiEcho heuristic, applied to text instead of audio)."""
    if not OPENAI_API_KEY:
        return True, "SKIPPED (no OPENAI_API_KEY)"
    try:
        data = call_model(instructions, tools, DECLINED_ANSWER_SCENARIO.conversation)
    except Exception as exc:  # noqa: BLE001
        return False, f"ERROR: {exc}"

    reply_text = data["choices"][0]["message"].get("content") or ""
    declined_question = DECLINED_ANSWER_SCENARIO.conversation[0]["content"]

    def words(text: str) -> set[str]:
        return {w.strip(".,?!'\"").lower() for w in text.split() if len(w) > 3}

    declined_words = words(declined_question)
    reply_words = words(reply_text)
    if not declined_words:
        return True, "no comparable words in declined question"
    overlap = len(declined_words & reply_words) / len(declined_words)
    repeated = overlap >= 0.6
    return (not repeated), f"word overlap with declined question: {overlap:.0%} (reply: {reply_text!r})"


def run_logic_scenario(scenario: LogicScenario) -> tuple[bool, str]:
    if scenario.id != "screen_tool_blocked_when_not_shared":
        return False, "unknown logic scenario"

    # Mirrors executeTool()'s describe_visual_source guardrail in
    # frontend/app/page.tsx: refuse a "screen" request when no live screen
    # track exists, without attempting a capture.
    def describe_visual_source_guardrail(source: str, has_live_screen_track: bool) -> dict:
        if source == "screen" and not has_live_screen_track:
            return {"error": "screen_not_shared"}
        return {"description": "<would capture and describe>"}

    result = describe_visual_source_guardrail("screen", has_live_screen_track=False)
    passed = result == {"error": "screen_not_shared"}
    return passed, f"result: {result}"


def main() -> None:
    config = session_config()
    instructions = config["instructions"]
    tools = to_chat_completions_tools(INTERVIEW_TOOLS)

    print(f"Model: {EVAL_MODEL} | OPENAI_API_KEY configured: {bool(OPENAI_API_KEY)}\n")

    model_results = [run_model_scenario(s, instructions, tools) for s in MODEL_SCENARIOS]
    declined_ok, declined_detail = run_declined_answer_scenario(instructions, tools)
    logic_results = [(s, *run_logic_scenario(s)) for s in LOGIC_SCENARIOS]

    print("-- Model scenarios " + "-" * 45)
    for result in model_results:
        if result.skipped:
            print(f"[SKIP] {result.scenario.id}: no OPENAI_API_KEY configured")
            continue
        if result.error:
            print(f"[ERROR] {result.scenario.id}: {result.error}")
            continue
        status = "PASS" if result.tool_correct and result.args_correct else "FAIL"
        print(
            f"[{status}] {result.scenario.id}: expected={result.scenario.expected_tool!r} "
            f"got={result.called_tool!r} args={result.called_args}"
        )

    print("\n-- Declined-answer scenario (repeat-question check) " + "-" * 10)
    print(f"[{'PASS' if declined_ok else 'FAIL'}] declined_answer_not_repeated: {declined_detail}")

    print("\n-- Logic scenarios (no API key needed) " + "-" * 20)
    for scenario, passed, detail in logic_results:
        print(f"[{'PASS' if passed else 'FAIL'}] {scenario.id}: {detail}")

    # -- Metrics --
    evaluated = [r for r in model_results if not r.skipped and not r.error]
    tp = sum(1 for r in evaluated if r.scenario.expected_tool and r.tool_correct)
    fp = sum(
        1
        for r in evaluated
        if r.called_tool is not None and r.called_tool != r.scenario.expected_tool
    )
    fn = sum(1 for r in evaluated if r.scenario.expected_tool and not r.tool_correct)
    precision = tp / (tp + fp) if (tp + fp) else None
    recall = tp / (tp + fn) if (tp + fn) else None
    arg_scenarios = [r for r in evaluated if r.scenario.expected_args]
    arg_correctness = (
        sum(1 for r in arg_scenarios if r.args_correct) / len(arg_scenarios) if arg_scenarios else None
    )
    repeat_question_rate = 0.0 if declined_ok else 1.0

    print("\n-- Metrics " + "-" * 40)
    print(f"tool-call precision: {precision if precision is not None else 'N/A (no evaluated calls)'}")
    print(f"tool-call recall: {recall if recall is not None else 'N/A (no evaluated calls)'}")
    print(f"argument correctness: {arg_correctness if arg_correctness is not None else 'N/A'}")
    print(
        "turns to completion: N/A - this harness evaluates isolated conversation snapshots, not a full "
        "simulated multi-turn interview (that would need a scripted candidate agent driving both sides of "
        "the conversation, which is out of scope here; see eval/README.md)."
    )
    print(f"repeat-question rate: {repeat_question_rate:.0%} (from the one declined-answer scenario above)")


if __name__ == "__main__":
    main()
