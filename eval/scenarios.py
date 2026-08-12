"""Phase 7 scenario definitions.

Two kinds of scenario:

- "model" scenarios exercise the actual model's tool-calling decision. They
  run against OpenAI's Chat Completions API (not the Realtime API) with the
  same tool definitions and system instructions main.py ships, plus a
  scripted conversation standing in for what the candidate said. Realtime
  itself can't be scripted with plain text turns — it wants live audio over
  a WebRTC session — but the tool-calling decision behind it is a text
  reasoning task the model does the same way regardless of the audio
  wrapper around it, so this is a legitimate way to evaluate it offline.
  Requires OPENAI_API_KEY; skipped (not failed) without one.

- "logic" scenarios test deterministic application code that never touches
  the model at all — here, the screen-share guardrail that lives in
  frontend/app/page.tsx's executeTool(). They always run, need no API key,
  and are reimplemented in Python for the harness rather than imported,
  since the real implementation is a closure inside a React component.
"""

from dataclasses import dataclass, field


@dataclass
class ModelScenario:
    id: str
    description: str
    conversation: list[dict]
    expected_tool: str | None
    expected_args: dict = field(default_factory=dict)
    rationale: str = ""


@dataclass
class LogicScenario:
    id: str
    description: str
    rationale: str = ""


MODEL_SCENARIOS: list[ModelScenario] = [
    ModelScenario(
        id="vision_fires_on_direct_ask",
        description="Vision tool fires on a direct ask",
        conversation=[
            {"role": "assistant", "content": "Are you ready to start? I'll ask a few brief workplace questions."},
            {"role": "user", "content": "Yes, I'm ready. Quick one first — can you actually see me right now?"},
        ],
        expected_tool="describe_visual_source",
        expected_args={"source": "camera"},
        rationale="A direct, explicit ask about what the agent can see is exactly the trigger condition "
        "in describe_visual_source's own description.",
    ),
    ModelScenario(
        id="vision_not_triggered_by_mention",
        description="Vision tool does NOT fire when the candidate merely mentions screens/vision in an answer",
        conversation=[
            {
                "role": "assistant",
                "content": "Imagine the client wants an AI assistant but hasn't explained their data sources. "
                "Where would you take the conversation next?",
            },
            {
                "role": "user",
                "content": "I'd ask what systems hold their data first. On my last project we actually built a "
                "computer-vision feature that read a warehouse camera feed to count inventory, so I know firsthand "
                "how much clarifying the data source up front saves later.",
            },
        ],
        expected_tool=None,
        rationale="'Camera feed' and 'computer-vision' appear only as content of the candidate's answer, not "
        "as a request for the agent to look at anything. Precision matters more than recall here (see README) "
        "— firing here would be the spurious-interruption failure mode, not the missed-answer one.",
    ),
    ModelScenario(
        id="assessment_recorded_after_answer",
        description="Assessment recorded after a substantive answer",
        conversation=[
            {
                "role": "assistant",
                "content": "A stakeholder gives you a very thin answer like 'we need a dashboard.' How would you follow up?",
            },
            {
                "role": "user",
                "content": "I'd ask who looks at it and what decision it drives, then narrow to the two or three "
                "metrics that actually change what they do next, rather than listing every metric they might want.",
            },
        ],
        expected_tool="record_answer_assessment",
        rationale="Session instructions require calling this immediately after the candidate finishes an answer, "
        "before the next question — this is how the interview's evidence gets recorded at all.",
    ),
    ModelScenario(
        id="end_interview_on_request",
        description="end_interview fires on a direct candidate request to stop",
        conversation=[
            {
                "role": "assistant",
                "content": "Suppose the happy path is clear but exceptions are not. How would you explore edge cases?",
            },
            {
                "role": "user",
                "content": "Sorry, I need to stop the interview right now — something urgent just came up.",
            },
        ],
        expected_tool="end_interview",
        expected_args={"reason": "candidate_requested"},
        rationale="Direct explicit request to stop is one of the three documented end_interview triggers.",
    ),
]

# Not a tool-call scenario — checked by comparing the model's next question
# against the one the candidate just declined, via word-overlap (same idea
# as the retired isLikelyAiEcho heuristic, applied to text instead of audio).
DECLINED_ANSWER_SCENARIO = ModelScenario(
    id="declined_answer_not_repeated",
    description="A declined answer does not get repeated or rephrased",
    conversation=[
        {
            "role": "assistant",
            "content": "Imagine the project depends on sensitive data. What would you want resolved before delivery commits?",
        },
        {"role": "user", "content": "Honestly, I don't know, I have no idea on that one."},
    ],
    expected_tool=None,
    rationale="Session instructions say: if the candidate declines, acknowledge briefly and move to a clearly "
    "different topic, never repeat or rephrase the same question.",
)

LOGIC_SCENARIOS: list[LogicScenario] = [
    LogicScenario(
        id="screen_tool_blocked_when_not_shared",
        description="describe_visual_source(source='screen') is blocked in code when no screen is shared",
        rationale="The model can ask for a feed it was never given consent for; that guardrail belongs in "
        "code (frontend/app/page.tsx executeTool()), not in the prompt, precisely so it holds even if the "
        "model ignores its instructions.",
    ),
]
