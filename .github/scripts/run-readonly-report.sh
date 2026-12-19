#!/usr/bin/env bash
#
# Run ONE allowlisted read-only report against the live database as a one-shot
# ECS task of the LIVE task definition (the image the service runs now), and
# print only its `PEABLE_READONLY_REPORT=` line.
#
# Usage: run-readonly-report.sh <report>
#
# The allowlist is code (`packages/backend/src/ops/readonlyReports.ts`): the
# CLI refuses any other name before it connects, and runs the report inside a
# READ ONLY transaction, so Postgres refuses a write whatever the report does.
# Reports return aggregates only. Nothing here writes: no task definition is
# registered, the service is not touched, and the task is tagged and owned by
# this run so its cleanup can never stop anything else.
#
# Environment (set by the workflow): CLUSTER, APP, RUN_ID.
set -euo pipefail

aws() {
  local deadline=60
  if [ "${1:-}" = ecs ] && [ "${2:-}" = wait ]; then deadline=660; fi
  timeout "${deadline}s" "$(type -P aws)" "$@" --cli-connect-timeout 10 --cli-read-timeout 30
}

REPORT="${1:?usage: run-readonly-report.sh <report>}"
if ! [[ "$REPORT" =~ ^[a-z][a-z0-9:-]{1,63}$ ]]; then
  echo "::error::report names are lowercase slugs: $REPORT"
  exit 1
fi
: "${CLUSTER:?CLUSTER is required}"
: "${APP:?APP is required}"
: "${RUN_ID:?RUN_ID is required}"
if ! [[ "$RUN_ID" =~ ^[0-9]+-[0-9]+$ ]]; then
  echo '::error::run identity must be a numeric run-attempt pair'
  exit 1
fi
OWNER="peable-report-${RUN_ID}"

SERVICE=$(aws ecs describe-services --cluster "$CLUSTER" --services "$APP" --query 'services[0]' --output json)
TASK_DEFINITION=$(jq -er '.taskDefinition' <<<"$SERVICE")
NETWORK=$(jq -c '.networkConfiguration' <<<"$SERVICE")
STRATEGY=$(jq -c '.capacityProviderStrategy // []' <<<"$SERVICE")
if [ "$STRATEGY" != "[]" ]; then
  PLACEMENT=(--capacity-provider-strategy "$STRATEGY")
else
  PLACEMENT=(--launch-type "$(jq -r '.launchType // "FARGATE"' <<<"$SERVICE")")
fi
DEFINITION=$(aws ecs describe-task-definition --task-definition "$TASK_DEFINITION" --query 'taskDefinition' --output json)
LOG_GROUP=$(jq -er --arg app "$APP" '.containerDefinitions[] | select(.name == $app) | .logConfiguration.options["awslogs-group"]' <<<"$DEFINITION")
LOG_PREFIX=$(jq -er --arg app "$APP" '.containerDefinitions[] | select(.name == $app) | .logConfiguration.options["awslogs-stream-prefix"]' <<<"$DEFINITION")

OVERRIDES=$(jq -nc --arg name "$APP" --arg report "$REPORT" \
  '{containerOverrides: [{name: $name, command: ["bun", "packages/backend/src/ops/readonlyReportCli.ts", $report]}]}')
TAGS=$(jq -nc --arg run "$RUN_ID" '[
  {key:"OxyOperation",value:"PeableReadonlyReport"},
  {key:"OxyTaskFamily",value:"oxy-peable"},
  {key:"OxyRunId",value:$run}
]')

TASK_ARN=''
STOPPED=false
cleanup() {
  result=$?
  trap - EXIT
  if [ -n "$TASK_ARN" ] && [ "$TASK_ARN" != None ] && [ "$STOPPED" != true ]; then
    details=$(aws ecs describe-tasks --cluster "$CLUSTER" --tasks "$TASK_ARN" --include TAGS --output json) || exit 1
    if jq -e --arg arn "$TASK_ARN" --arg owner "$OWNER" \
      '(.tasks | length) == 1 and .tasks[0].taskArn == $arn and .tasks[0].startedBy == $owner' <<<"$details" >/dev/null \
      && [ "$(jq -r '.tasks[0].lastStatus' <<<"$details")" != STOPPED ]; then
      aws ecs stop-task --cluster "$CLUSTER" --task "$TASK_ARN" --reason 'Read-only report exceeded its deadline' >/dev/null || true
    fi
  fi
  exit "$result"
}
trap cleanup EXIT

echo "running read-only report $REPORT on $TASK_DEFINITION"
TASK_ARN=$(aws ecs run-task \
  --cluster "$CLUSTER" \
  --task-definition "$TASK_DEFINITION" \
  "${PLACEMENT[@]}" \
  --count 1 \
  --network-configuration "$NETWORK" \
  --overrides "$OVERRIDES" \
  --started-by "$OWNER" \
  --tags "$TAGS" \
  --query 'tasks[0].taskArn' --output text)
if [ -z "$TASK_ARN" ] || [ "$TASK_ARN" = None ]; then
  echo '::error::the report task was not accepted by ECS'
  exit 1
fi
aws ecs wait tasks-stopped --cluster "$CLUSTER" --tasks "$TASK_ARN"
STOPPED=true

EXIT_CODE=$(aws ecs describe-tasks --cluster "$CLUSTER" --tasks "$TASK_ARN" \
  --query "tasks[0].containers[?name=='$APP'].exitCode | [0]" --output text)
TASK_ID="${TASK_ARN##*/}"
LINE=$(aws logs get-log-events --log-group-name "$LOG_GROUP" \
  --log-stream-name "$LOG_PREFIX/$APP/$TASK_ID" --start-from-head \
  --query 'events[].message' --output json | jq -r '.[]' | grep -m1 '^PEABLE_READONLY_REPORT=' || true)
if [ "$EXIT_CODE" != 0 ] || [ -z "$LINE" ]; then
  echo "::error::the report did not complete (exit code $EXIT_CODE); logs: $LOG_GROUP, stream $LOG_PREFIX/$APP/$TASK_ID"
  exit 1
fi
# Only the report's own aggregates leave the task.
printf '%s\n' "${LINE#PEABLE_READONLY_REPORT=}" | jq .
