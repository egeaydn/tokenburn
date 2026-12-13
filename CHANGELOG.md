# Changelog

## Unreleased

- MCP `get_spend_summary` `anonymize`: project paths become `Project 1..N` (ranked by cost, like `report --anonymize`) so answers can be shared safely
- `tokenburn session` command and MCP `by: "session"`: find the most expensive individual sessions; rows now carry a `projects` list (also in `--json` output)
- `tokenburn doctor`: shows where each adapter looks, how many requests and sessions it found, the period covered, and models without a price; hints at `CLAUDE_CONFIG_DIR` / `CODEX_HOME` when nothing is found
- MCP `compare_periods` tool: this month vs last month with a same-days comparison, plus the models that changed most
- MCP `check_budget` tool: spend vs a USD limit, month-end projection and top models
- MCP `get_spend_summary`: calendar `period` (`today`, `last_7_days`, `this_month`, `last_month`), `since`/`until` and `model` filters; responses include cache savings, cache hit rate and the resolved local date range
- MCP server (`tokenburn-mcp`) with `get_spend_summary` and `list_providers`, so Claude can answer spending questions
- Fix: `npx tokenburn-ai` now runs the CLI (the package exposes a `tokenburn-ai` command again)
- `--csv` output for `daily`, `monthly` and `project`
- `--watch [seconds]` live mode, `--sort cost|key`, `month` command, and a stderr warning for unpriced models in `--json`/`--csv`
- `--budget <usd>`: warn on stderr and exit with code 1 when total cost exceeds the limit
- `model` command, plus `--model` and `--top` filters
- `today` and `week` commands, and `--last 7d` / `--last 2w`
- Cache hit rate and net cache saving under the table; new `cacheSavedUSD` field in JSON and CSV

## 0.1.0

First release.

- Claude Code and Codex CLI adapters (Codex plain and zstd-compressed sessions)
- `daily`, `monthly`, `project` commands with `--since`, `--until`, `--provider`, `--json`
- `report`: self-contained offline HTML report with system, light and dark themes
- API-equivalent cost with separate cache read / 5m write / 1h write pricing; unknown models are flagged, never guessed
