# `burnoff-usage-fetch`

Standalone CI helper for producing `.burnoff-ci/provider-usage.json` from provider-controlled billing/telemetry surfaces so `burnoff pr-cost --provider-usage` and `burnoff ci-gate --strict` can evaluate numbers developers did not edit.

Kept in its own package so the core `burnoff` CLI preserves **zero outbound runtime network calls**.

## Sources

1. **Claude Code Analytics Admin API** (`ANTHROPIC_ADMIN_API_KEY`):
   ```bash
   npx burnoff-usage-fetch --source anthropic-admin --start-date 2026-12-01 --out .burnoff-ci/provider-usage.json
   ```
   Produces `totalCostUsd`, `perUserDailyUsd`, and `teamWeeklyUsd` for `.burnoff.yaml` `ciBudgetGate.perUserDailyUsd` / `ciBudgetGate.teamWeeklyUsd` enforcement.

2. **OpenTelemetry Collector Export**:
   ```bash
   npx burnoff-usage-fetch --source otel --input otel-spans.json --out .burnoff-ci/provider-usage.json
   ```
