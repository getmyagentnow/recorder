// The Claude Code hook events the recorder installs. `gman init` and `gman doctor` (in the recorder package) own the
// settings edits; this list is shared so capture and install agree on what's hooked.

export const LOCKED_HOOK_EVENTS = [
  "PreToolUse",
  "PostToolUse",
  "PostToolUseFailure",
  "SubagentStart",
  "SubagentStop",
  "SessionStart",
  "SessionEnd", // close signal for session-grace finality; captured, not emitted
] as const;
