#!/usr/bin/env bash
# Clean-machine onboarding run, timed. In a fresh node:<major> container with
# only Node and Claude Code installed, it:
#   1. runs `npx -y <tarball> init --yes` in a new project directory
#   2. checks that init changed no file outside its declared write set
#   3. runs one scripted Claude Code session (Read, Bash, a failing Bash, a subagent)
#   4. waits until `gman open --json` shows that session with telemetry joined
# and fails unless step 1 → step 4 takes under 300 seconds. Prints a timestamp
# per step and a final RESULT JSON line.
#
# Usage: tests/e2e/clean-machine.sh <node-major> <path-to-tarball> <claude-token-file>
# The token reaches the container only through a 0600 env file and is never printed.
set -euo pipefail
MAJOR="${1:?node major}"; TARBALL="$(cd "$(dirname "$2")" && pwd)/$(basename "$2")"; TOKEN_FILE="${3:?token file}"
CLAUDE_VERSION="${CLAUDE_VERSION:-latest}"
DOCKER="${DOCKER:-docker}"
[ -f "$TARBALL" ] || { echo "no tarball at $TARBALL" >&2; exit 2; }
ENV_FILE="$(mktemp)"; trap 'rm -f "$ENV_FILE"' EXIT
chmod 600 "$ENV_FILE"
printf 'CLAUDE_CODE_OAUTH_TOKEN=%s\n' "$(tr -d '\n' < "$TOKEN_FILE")" > "$ENV_FILE"

$DOCKER run --rm -i --env-file "$ENV_FILE" -e CLAUDE_VERSION="$CLAUDE_VERSION" \
  -v "$TARBALL:/pkg/recorder.tgz:ro" -u node -w /home/node "node:${MAJOR}-bookworm-slim" bash -s <<'IN_CONTAINER'
set -euo pipefail
export HOME=/home/node NPM_CONFIG_PREFIX=/home/node/.npm-global PATH=/home/node/.npm-global/bin:$PATH NPM_CONFIG_UPDATE_NOTIFIER=false NPM_CONFIG_FUND=false
now() { node -e 'process.stdout.write(String(Date.now()/1000))'; }
since() { node -e 'process.stdout.write((Number(process.argv[1]) - Number(process.argv[2])).toFixed(1))' "$1" "$2"; }
stamp() { printf '[%s] %s\n' "$(date -u +%H:%M:%S)" "$*"; }
snapshot() { node -e '
const fs=require("fs"),path=require("path"),crypto=require("crypto");const out={};const skip=new Set([".npm",".npm-global",".gman"]);
(function walk(d,top){for(const e of fs.readdirSync(d,{withFileTypes:true})){if(top&&skip.has(e.name))continue;const p=path.join(d,e.name);
if(e.isDirectory())walk(p,false);else if(e.isFile())out[p]=crypto.createHash("sha256").update(fs.readFileSync(p)).digest("hex");}})(process.env.HOME,true);
fs.writeFileSync(process.argv[1],JSON.stringify(out));' "$1"; }

# ---- machine prep (not timed): Node is in the image; add Claude Code ----
stamp "prep: node $(node --version); installing Claude Code ${CLAUDE_VERSION}"
npm i -g --silent "@anthropic-ai/claude-code@${CLAUDE_VERSION}" >/dev/null 2>&1
stamp "prep: claude $(claude --version | head -1)"
mkdir -p ~/proj && cd ~/proj && echo "hello from fixture" > note.txt
snapshot /tmp/before.json

# ---- the timed run ----
T0=$(now); stamp "T0 init start"
npx -y file:/pkg/recorder.tgz init --yes
T1=$(now); stamp "T1 init done (+$(since "$T1" "$T0")s)"

snapshot /tmp/after.json
node -e '
const a=require("/tmp/before.json"),b=require("/tmp/after.json");
const changed=[...new Set([...Object.keys(a),...Object.keys(b)])].filter(p=>a[p]!==b[p]).sort();
const allowed=new Set(["/home/node/.claude/settings.json","/home/node/proj/.claude/settings.local.json"]);
const bad=changed.filter(p=>!allowed.has(p));
console.log("init wrote: "+changed.join(", "));
if(bad.length){console.error("init changed files outside its write set: "+bad.join(", "));process.exit(1);}'

claude -p --model haiku --allowedTools "Read,Bash,Agent,Task" --output-format json \
  'Do exactly these steps, one tool call each: 1) Read note.txt. 2) Run bash: echo step-two. 3) Run bash: cat missing-file.txt (it fails; continue). 4) Use the Agent tool to start one general-purpose subagent whose only job is to run bash: ls. Then reply DONE.' > /tmp/claude.json 2>/tmp/claude.err < /dev/null || { echo "claude failed:"; cat /tmp/claude.err /tmp/claude.json; exit 1; }
T2=$(now); stamp "T2 Claude session done (+$(since "$T2" "$T1")s)"

GMAN=~/.gman/bin/current/bin/gman
SUMMARY=""; S=""
for i in $(seq 1 120); do
  S=$($GMAN open --json --no-open 2>/dev/null || true)
  if [ -n "$S" ] && node -e 'const s=JSON.parse(process.argv[1]); process.exit(s.llm_requests>0 && s.joined_tool_calls>0 && s.tool_failures>0 && s.subagents>0 ? 0 : 1)' "$S"; then SUMMARY="$S"; break; fi
  sleep 1
done
T3=$(now); stamp "T3 session visible in the local viewer (+$(since "$T3" "$T2")s after the session ended)"
if [ -z "$SUMMARY" ]; then echo "session never became visible with telemetry joined. Last: ${S:-none}"; $GMAN doctor || true; exit 1; fi
node -e '
const s=JSON.parse(process.argv[1]); const total=Number(process.argv[2]);
const out={ node: process.version, claude: process.argv[6], total_seconds:+total.toFixed(1), init_seconds:+Number(process.argv[3]), session_seconds:+Number(process.argv[4]), visible_after_seconds:+Number(process.argv[5]),
  activities:s.activities, by_type:s.by_type, llm_requests:s.llm_requests, joined_tool_calls:s.joined_tool_calls, tool_failures:s.tool_failures, subagents:s.subagents, under_5_minutes: total<300 };
console.log("RESULT "+JSON.stringify(out)); process.exit(total<300?0:1);' \
  "$SUMMARY" "$(since "$T3" "$T0")" "$(since "$T1" "$T0")" "$(since "$T2" "$T1")" "$(since "$T3" "$T2")" "$(claude --version | head -1)"
$GMAN doctor || true
IN_CONTAINER
