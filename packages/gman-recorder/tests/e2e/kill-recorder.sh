#!/usr/bin/env bash
# Kill the recorder in the middle of a Claude Code session. Passes only if:
#   - Claude finishes normally (exit 0, its final reply present),
#   - hooks keep journaling after the kill,
#   - right after the kill, `gman doctor` exits non-zero and names the problem
#     and the fix,
#   - the next hook brings the recorder back (new pid, fresh heartbeat),
#   - afterwards doctor reports the downtime window.
#
# Usage: tests/e2e/kill-recorder.sh <node-major> <path-to-tarball> <claude-token-file>
set -euo pipefail
MAJOR="${1:?node major}"; TARBALL="$(cd "$(dirname "$2")" && pwd)/$(basename "$2")"; TOKEN_FILE="${3:?token file}"
CLAUDE_VERSION="${CLAUDE_VERSION:-latest}"
DOCKER="${DOCKER:-docker}"
ENV_FILE="$(mktemp)"; trap 'rm -f "$ENV_FILE"' EXIT
chmod 600 "$ENV_FILE"
printf 'CLAUDE_CODE_OAUTH_TOKEN=%s\n' "$(tr -d '\n' < "$TOKEN_FILE")" > "$ENV_FILE"

$DOCKER run --rm -i --env-file "$ENV_FILE" -e CLAUDE_VERSION="$CLAUDE_VERSION" \
  -v "$TARBALL:/pkg/recorder.tgz:ro" -u node -w /home/node "node:${MAJOR}-bookworm-slim" bash -s <<'IN_CONTAINER'
set -euo pipefail
export HOME=/home/node NPM_CONFIG_PREFIX=/home/node/.npm-global PATH=/home/node/.npm-global/bin:$PATH NPM_CONFIG_UPDATE_NOTIFIER=false NPM_CONFIG_FUND=false
stamp() { printf '[%s] %s\n' "$(date -u +%H:%M:%S)" "$*"; }
fail() { echo "FAIL: $*"; exit 1; }
npm i -g --silent "@anthropic-ai/claude-code@${CLAUDE_VERSION}" >/dev/null 2>&1
mkdir -p ~/proj && cd ~/proj
npx -y file:/pkg/recorder.tgz init --yes >/dev/null
GMAN=~/.gman/bin/current/bin/gman
pidof_daemon() { node -e 'try{process.stdout.write(String(JSON.parse(require("fs").readFileSync(process.env.HOME+"/.gman/daemon.pid","utf8")).pid))}catch{}'; }
hook_records() { node -e 'let b;try{b=require("fs").readFileSync(process.env.HOME+"/.gman/journal/records.log")}catch{b=Buffer.alloc(0)};let n=0,i=0;while((i=b.indexOf("\"kind\":\"hook\"",i))>=0){n++;i++}process.stdout.write(String(n))'; }
PID1=$(pidof_daemon); [ -n "$PID1" ] || fail "recorder not running after init"
stamp "recorder pid $PID1"

claude -p --model haiku --allowedTools "Bash" --output-format json \
  'Run these bash commands one at a time, one tool call each, waiting for each: sleep 4; echo one; sleep 6; echo two; sleep 4; echo three. Then reply with exactly: KILLTEST-DONE' > /tmp/claude.json 2>/tmp/claude.err < /dev/null &
CPID=$!

# Wait for the first tool call to be journaled, then kill -9 the recorder.
for i in $(seq 1 120); do [ "$(hook_records)" -ge 2 ] && break; sleep 0.5; done
kill -9 "$PID1"; KILL_AT=$(date +%s)
BEFORE=$(hook_records)
stamp "killed recorder $PID1 with $BEFORE hook records journaled"
sleep 0.3
set +e; DOC=$($GMAN doctor 2>&1); DRC=$?; set -e
echo "$DOC" | sed -n '/scope:/,$p'
[ $DRC -ne 0 ] || fail "doctor exited 0 right after the recorder was killed"
echo "$DOC" | grep -q 'FAIL  recorder' || fail "doctor did not report the recorder down"
echo "$DOC" | grep -q 'fix: .*start' || fail "doctor gave no fix for the recorder"

set +e; wait $CPID; CRC=$?; set -e
[ $CRC -eq 0 ] || { cat /tmp/claude.err; fail "claude exited $CRC"; }
grep -q 'KILLTEST-DONE' /tmp/claude.json || fail "claude's final reply is missing"
AFTER=$(hook_records)
[ "$AFTER" -gt "$BEFORE" ] || fail "no hook records after the kill ($BEFORE → $AFTER)"
stamp "claude finished normally; hook records $BEFORE → $AFTER"

for i in $(seq 1 20); do PID2=$(pidof_daemon); [ -n "$PID2" ] && [ "$PID2" != "$PID1" ] && kill -0 "$PID2" 2>/dev/null && break; sleep 0.5; done
[ -n "${PID2:-}" ] && [ "$PID2" != "$PID1" ] || fail "the recorder was not restarted by a later hook"
stamp "recorder restarted by a hook: pid $PID2"
set +e; DOC2=$($GMAN doctor 2>&1); set -e
echo "$DOC2" | grep -E 'gaps|recorder ' || true
echo "$DOC2" | grep -q 'the recorder was down while Claude Code was running' || fail "doctor did not report the downtime window"
echo "RESULT {\"claude_exit\":$CRC,\"hook_records_before_kill\":$BEFORE,\"hook_records_after\":$AFTER,\"doctor_exit_after_kill\":$DRC,\"restarted_pid\":$PID2}"
IN_CONTAINER
