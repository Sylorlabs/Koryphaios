#!/usr/bin/env bash
# Read-only orchestration helper for one skill: deterministic rounds, regression
# closure, and blind review staging. It never ingests a review; ingestion stays a
# manual step so a review of a failed pair cannot land.
#
# Usage:
#   scripts/skill-qualification-finish.sh <skill> [--log-dir <dir>]
#
# The repository root is derived from the script location. The progress log is
# written under --log-dir (default: <root>/outputs/skill-qualification-finish/,
# which is git-ignored campaign output).
set -u
skill="${1:?skill name required}"
shift || true
script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
root="$(cd "$script_dir/.." && pwd)"
log_dir="$root/outputs/skill-qualification-finish"
while [ $# -gt 0 ]; do
  case "$1" in
    --log-dir)
      log_dir="${2:?--log-dir requires a directory}"
      shift 2
      ;;
    *)
      echo "unknown argument: $1" >&2
      exit 2
      ;;
  esac
done
mkdir -p "$log_dir"
log="$log_dir/x-$skill.log"
cd "$root" || exit 1
: > "$log"

inspect() {
  bun run --no-env-file scripts/skill-eval-inspect.ts "$@" 2>/dev/null
}

gate_regr() {
  inspect gate "$skill" | grep -o 'regr=[0-9]*' | head -1 | cut -d= -f2
}
gate_state() {
  inspect gate "$skill" | grep -o '\[[a-z-]*\]' | head -1
}

echo "=== $skill round 1" >> "$log"
bun run --no-env-file scripts/run-skill-v5-qualification-campaign.ts \
  --skill="$skill" --executor=codex --model=gpt-5.6-sol \
  --wall-clock-ms=900000 --force --concurrency=1 2>&1 \
  | grep -E '"type":"(progress|summary)"' >> "$log"

for attempt in 1 2 3; do
  regr="$(gate_regr)"
  echo "=== $skill regressions after round: ${regr:-?} (state $(gate_state))" >> "$log"
  if [ -z "$regr" ] || [ "$regr" = "0" ]; then break; fi
  echo "=== $skill open-regressions attempt $attempt" >> "$log"
  bun run --no-env-file scripts/run-skill-v5-qualification-campaign.ts \
    --skill="$skill" --executor=codex --model=gpt-5.6-sol \
    --open-regressions --wall-clock-ms=900000 --concurrency=1 2>&1 \
    | grep -E '"type":"(progress|summary)"' >> "$log"
done

echo "=== $skill final: $(gate_state) regr=$(gate_regr)" >> "$log"
echo "=== $skill staging blind review" >> "$log"
KORY_SKILL_BLIND_REVIEWER_PROVIDER=inferhub bun run --no-env-file \
  scripts/run-skill-v5-blind-review-campaign.ts --skill="$skill" \
  --reviewer-adapter=scripts/kory-inferhub-stateless-reviewer \
  --reviewer-model=deepseek-v4.1-flash-1017 --concurrency=1 --retry-failed \
  --max-reviewer-attempts=3 2>&1 | grep -E '"reviewed"|"failures"' >> "$log"
echo "=== $skill done" >> "$log"
