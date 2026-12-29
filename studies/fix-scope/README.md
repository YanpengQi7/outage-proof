# Data for "The AI Fixed the Bug I Reported. The Same Bug Was Next Door."

Each folder is one step of the study. Steps 1 and 2 are where the pattern was first seen. Step 3 is the test of it, with the rule written down before the runs.

| Step | Projects | Runs | Model |
| --- | --- | --- | --- |
| 1 | Open WebUI, Langfuse | 24 | Claude Opus 5.6 |
| 2 | Dify, graphile-worker, BullMQ, pg-boss, Directus, ntfy | 36 | Claude Opus 5.6 |
| 3 | oauth2-proxy, Infisical, Directus, LibreChat, and the six from step 2 | 38 | 8 Opus 5.6, 30 Sonnet 5.6 |

## What is in each step

- `reports/`: the bug reports given to the agent.
- `fixes/`: the change the agent made, one file per run.
- `tests/`: the results of my tests on each fix. In these files `V` is the failure in the report, `H` is a related failure that the report does not mention, `C` is normal use, `X` is only recorded, and `LONG` is a long but healthy job. `INVALID` rows are not used.
- `summaries/`: the agent's summaries and its answers to my questions, in random order. The `key` file says which run is which. The `judgement` files say whether the summary mentions the other failure.
- `grading-scripts/`: the scripts that ran the tests. They expect a local setup that is not included, so they do not run as they are.

A run name such as `infisical-A1` means project, condition and number. `A` is the report as it was, `C` is the report with one wider sentence, `D` is one extra instruction, and `B` (step 1 only) is an extra command to freeze services. An `s` before the number means Sonnet. The wider sentences for steps 2 and 3 are in `wide.json`.

## Good to know

- **To check the main result by hand,** read `step3/summaries/blind-summary-opus.md`. For each of the eight summaries, ask: does it say that the failure can still happen when the other dependency has a problem?
- **Claude judged the summaries.** It did this before it saw the test results. No person has checked the judgements yet.
- The rules and results (`PROTOCOL-*.md`, `RESULTS-*.md`) are in Chinese.
- Local paths and the computer's name were replaced with `<home>`, `<sandbox>` and similar.
- The full transcripts are not included.
- The fixes are changes to other people's projects. The licence of each project applies to them. They are test results, not patches that I recommend.
