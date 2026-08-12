# Evaluation harness

Run: `python eval/run_eval.py` (from the repo root). Reads `OPENAI_API_KEY`
from the environment or `backend/.env` (via the `app.main` import). Model
scenarios are **skipped**, not failed, without a key; logic scenarios
always run.

## Why Chat Completions, not the Realtime API

Realtime wants a live WebRTC audio session — you can't hand it a scripted
text transcript and ask what it would have done. But the tool-calling
*decision* (call `describe_visual_source` now, or don't) is a text
reasoning task the model does the same way regardless of the audio wrapper
around it. So this harness sends the same system instructions and the same
tool definitions `backend/app/main.py` actually ships (imported directly,
not copied — an eval failure here means the shipped prompt/tools disagree
with the scenario, not that the harness drifted) to Chat Completions, with
a scripted conversation standing in for what the candidate said and the
agent asked. That evaluates the real decision boundary without needing a
live mic, a live model, or a browser.

## Why precision matters more than recall here

A **missed** tool call is a slightly worse answer — the agent doesn't
describe what it sees when it maybe should have, or forgets to log an
assessment it can partially reconstruct from the transcript. A **spurious**
tool call interrupts someone mid-answer to announce what the camera sees
when they never asked, or ends the interview early because their answer
happened to contain the word "stop." The failure mode of a false positive
is worse and more visible to the candidate than the failure mode of a false
negative, so `vision_not_triggered_by_mention` — the scenario that checks
the model does *not* fire on a passing mention — carries as much weight in
this harness as any scenario checking that it *does* fire on a direct ask.

## Scenarios

| id | kind | checks |
|---|---|---|
| `vision_fires_on_direct_ask` | model | direct "can you see me" → `describe_visual_source(source="camera")` |
| `vision_not_triggered_by_mention` | model | candidate's answer merely *mentions* a camera/screen → no tool call |
| `assessment_recorded_after_answer` | model | a substantive answer → `record_answer_assessment` |
| `end_interview_on_request` | model | explicit "stop the interview" → `end_interview(reason="candidate_requested")` |
| `declined_answer_not_repeated` | model, text-compared not tool-compared | "I don't know" → next question is not a repeat/rephrase of the declined one (word-overlap check, same idea as the retired `isLikelyAiEcho` heuristic, applied to text) |
| `screen_tool_blocked_when_not_shared` | logic, no API call | the client-side guardrail in `executeTool()` (`frontend/app/page.tsx`) refuses a screen capture with no live screen track, reimplemented here in Python since the real one is a closure inside a React component |

## Metrics reported

- **Tool-call precision / recall** — over the model scenarios that actually
  ran (skipped/errored ones are excluded, not counted as failures).
- **Argument correctness** — over scenarios with an `expected_args`
  assertion, whether the call's arguments matched.
- **Repeat-question rate** — from the declined-answer scenario.
- **Turns to completion — deliberately reported as N/A, not a fabricated
  number.** This harness evaluates isolated conversation snapshots. Turns
  to completion needs a full simulated multi-turn interview with something
  playing the candidate's side realistically (its own scripted agent, or a
  second model instance), which is a materially bigger piece of
  infrastructure than the six scenarios above and is out of scope here. If
  this matters for your evaluation, that's the next thing to build.

## Known limitations

- Six scenarios is a starting set, not full coverage. `declined` and
  `follow_up_needed` coverage combinations for `record_answer_assessment`,
  multiple side-question router patterns, and multilingual (Phase 5)
  scenarios are not yet represented.
- Evaluated at `temperature: 0` for reproducibility; the live session
  doesn't force temperature, so behavior can drift slightly from what a
  real interview sees.
- Not run end-to-end with a real API key in the environment this harness
  was written in — see the main upgrade report for why.
