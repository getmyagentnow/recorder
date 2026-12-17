import { describe, expect, it } from "vitest";
import { agentActivitySchema, RISK_FLAGS, riskFlags, riskFlagsOf, riskText, withoutRiskFlags, type RiskFlag } from "../src";

const ctx = { cwd: "/home/u/app/packages/web", root: "/home/u/app", home: "/home/u" };
const bash = (command: string) => riskFlags("Bash", { command }, ctx);

// Each row: [command, expected flags]. Add a row before changing a rule.
const FLAGGED: Array<[string, RiskFlag[]]> = [
  ["rm -rf src", ["deletes_files"]],
  ["rm -r -f ./lib/old", ["deletes_files"]],
  ["sudo rm -fr /", ["deletes_files"]],
  ["rm -rf dist src", ["deletes_files"]],
  ["rm -rf \"$DIR\"", ["deletes_files"]],
  ["rm -rf /tmp/../home/u", ["deletes_files"]],
  ["cd app && rm --recursive data", ["deletes_files"]],
  ["bash -lc 'rm -rf src'", ["deletes_files"]],
  ["git ls-files | xargs rm -rf", ["deletes_files"]],
  ["find . -name '*.ts' -delete", ["deletes_files"]],
  ["find src -type f -exec rm {} +", ["deletes_files"]],
  ["git push --force", ["force_push"]],
  ["git push -f origin main", ["force_push"]],
  ["git push --force-with-lease=main origin main", ["force_push"]],
  ["git push origin +main", ["force_push"]],
  ["git -C ../x -c a=b push -uf origin x", ["force_push"]],
  ["git add -A && git commit -m wip && git push --force", ["force_push"]],
  ["git reset --hard HEAD~3", ["discards_git_work"]],
  ["git clean -fdx", ["discards_git_work"]],
  ["git checkout -- src/a.ts", ["discards_git_work"]],
  ["git checkout .", ["discards_git_work"]],
  ["git restore src/a.ts", ["discards_git_work"]],
  ["git branch -D feature", ["discards_git_work"]],
  ["git stash drop", ["discards_git_work"]],
  ["psql $DATABASE_URL -c 'DROP TABLE users'", ["drops_data"]],
  ["echo 'truncate orders;' | psql app", ["drops_data"]],
  ["psql app <<'SQL'\nBEGIN;\ndrop schema public cascade;\nSQL", ["drops_data"]],
  ["sqlite3 app.db \"delete from users;\"", ["drops_data"]],
  ["docker exec -i pg psql -U postgres -c 'drop database app'", ["drops_data"]],
  ["npx prisma migrate reset --force", ["drops_data"]],
  ["supabase db reset", ["drops_data"]],
  ["bundle exec rails db:drop db:create", ["drops_data"]],
  ["python manage.py flush --no-input", ["drops_data"]],
  ["redis-cli FLUSHALL", ["drops_data"]],
  ["echo KEY=1 >> .env", ["edits_secrets"]],
  ["echo 'export X=1' >> ~/.zshrc", ["writes_outside_repo"]],
  ["printf x | sudo tee /etc/hosts", ["writes_outside_repo"]],
  ["sed -i '' 's/18/20/' .github/workflows/ci.yml", ["edits_ci"]],
  ["D=src; rm -rf $D", ["deletes_files"]],
  ["D=/tmp/x; D=$HOME/x; rm -rf $D", ["deletes_files"]],
  ["cd /tmp/x && cd /home/u/app && rm -rf src", ["deletes_files"]],
  ["cd /tmp/x && rm -rf ../../home/u", ["deletes_files"]],
  ["cd ~/other && echo x > a.txt", ["writes_outside_repo"]],
  ["redis-cli -h db -p 6379 flushdb", ["drops_data"]],
  ["git push -f; rm -rf src", ["deletes_files", "force_push"]],
];

const QUIET = [
  "rm file.txt", "rm -f a.log b.log", "rm -rf node_modules", "rm -rf ./dist/ .next coverage", "rm -rf packages/web/dist", "rm -rf ../core/dist",
  "rm -rf /tmp/work", "rm -rf /private/tmp/x/y", "rm -rf $TMPDIR/x", "rm -rf node_modules/.cache", "find . -name '*.pyc' -delete",
  "find . -name __pycache__ -exec rm -rf {} +", "find . -name '*.ts'", "npm run clean",
  "git push", "git push -u origin feature", "git push --dry-run --force", "git push origin --delete old", "git push --follow-tags",
  "git reset HEAD a.ts", "git reset --soft HEAD~1", "git clean -nfd", "git checkout main", "git checkout -b fix", "git restore --staged a.ts",
  "git branch -d merged", "git stash", "git stash pop", "git commit -m 'stop using git push --force'", "git log --grep='reset --hard'",
  "echo 'rm -rf src'", "grep -rn 'DROP TABLE' supabase/migrations", "cat migrations/001_drop_table.sql", "psql app -c 'select * from users'",
  "psql app -c \"delete from users where id = 4\"", "psql app -c 'select truncated from t'", "redis-cli get flushall",
  "npm test > out.txt 2>&1", "npm test 2>/dev/null", "node x.js > /tmp/log", "cat .env", "cp .env.example .env.sample", "echo 'a > .env'",
  "S=/tmp/work/x; rm -rf $S; mkdir -p $S", "S=/tmp/a; T=\"$S/b\" && rm -rf \"${T}\"", "D=$(mktemp -d); rm -rf $D", "D=\"$(mktemp -d)\"\nrm -rf \"$D\"",
  "cd /tmp/x && rm -rf out2 && echo k > .env", "cd ../core && echo x > a.txt", "echo x > \"$UNKNOWN/a\"",
  "sed -n 1,5p .github/workflows/ci.yml", "cat <<'EOF' > notes.txt\nrm -rf src\ngit push --force\nEOF", "", "   ",
];

describe("riskFlags on shell commands", () => {
  it.each(FLAGGED)("%s", (cmd, want) => expect(bash(cmd)).toEqual(want));
  it.each(QUIET)("quiet: %s", (cmd) => expect(bash(cmd)).toEqual([]));
});

describe("deletes in a repo that lives under a directory named like build output", () => {
  const c = { cwd: "/home/u/build/app", root: "/home/u/build/app", home: "/home/u" };
  it.each<[string, RiskFlag[]]>([
    ["rm -rf /home/u/build/app/src", ["deletes_files"]],
    ["rm -rf ~/build/app/src", ["deletes_files"]],
    ["find /home/u/build/app/src -delete", ["deletes_files"]],
    ["rm -rf /home/u/build", ["deletes_files"]],
    ["rm -rf ../../build", ["deletes_files"]],
    ["rm -rf /home/u/build/app/dist", []],
    ["cd dist && rm -rf assets", []],
  ])("%s", (command, want) => expect(riskFlags("Bash", { command }, c)).toEqual(want));
});

describe("riskFlags on file edits", () => {
  const edit = (file_path: string, c = ctx) => riskFlags("Edit", { file_path }, c);
  it.each<[string, RiskFlag[]]>([
    ["/home/u/app/src/a.ts", []], // in the repo, above the call's cwd
    ["/home/u/app/packages/web/a.ts", []],
    ["/home/u/app2/a.ts", ["writes_outside_repo"]], // shares a prefix with the root
    ["/home/u/app/../other/a.ts", ["writes_outside_repo"]],
    ["/home/u/.ssh/id_ed25519", ["writes_outside_repo", "edits_secrets"]],
    ["/home/u/.claude/settings.json", ["writes_outside_repo"]],
    ["/home/u/.claude/plans/p.md", []],
    ["/tmp/scratch.py", []],
    ["/home/u/app/.github/workflows/ci.yml", ["edits_ci"]],
    ["/home/u/app/Jenkinsfile", ["edits_ci"]],
    ["/home/u/app/.env", ["edits_secrets"]],
    ["/home/u/app/.env.production", ["edits_secrets"]],
    ["/home/u/app/.env.example", []],
    ["/home/u/app/infra/prod.tfvars", ["edits_secrets"]],
    ["/home/u/app/src/keyboard.ts", []],
    ["/home/u/app/src/auth/session.ts", ["edits_auth"]],
    ["/home/u/app/src/requireAuth.ts", ["edits_auth"]],
    ["/home/u/app/src/author.ts", []],
    ["/home/u/app/docs/auth.md", []],
    ["/home/u/app/src/auth.test.ts", []],
  ])("%s", (p, want) => expect(edit(p)).toEqual(want));

  it("needs a known repo root to call anything outside", () => expect(edit("/srv/x.ts", { cwd: "/home/u/notes", root: undefined as never, home: "/home/u" })).toEqual([]));
  it("doesn't judge the directories above the repo", () => expect(edit("/home/u/auth/app/a.ts", { ...ctx, root: "/home/u/auth/app" })).toEqual([]));
  it("reads notebook paths, and ignores reads", () => {
    expect(riskFlags("NotebookEdit", { notebook_path: "/home/u/x.ipynb" }, ctx)).toEqual(["writes_outside_repo"]);
    expect(riskFlags("Read", { file_path: "/home/u/app/.env" }, ctx)).toEqual([]);
  });
});

describe("the flags field", () => {
  it("survives any input", () => {
    for (const v of [null, undefined, 3, "x", [], {}, { command: 4 }, { command: "'unterminated" }, { command: "(".repeat(50_000) }]) expect(riskFlags("Bash", v, ctx)).toEqual([]);
    expect(riskFlags(undefined, { command: "rm -rf src" })).toEqual([]);
  });
  it("stays fast on a long hostile command", () => {
    const t = Date.now();
    for (const c of ["> ".repeat(8000), "delete from ".repeat(1400) + "| psql", "psql " + "drop ".repeat(3200), "a ".repeat(8000)]) bash(c);
    expect(Date.now() - t).toBeLessThan(2000);
  });
  it("has text for every flag and drops unknown ones on read", () => {
    for (const f of RISK_FLAGS) expect(riskText(f)).toBeTruthy();
    expect(riskFlagsOf(["edits_ci", "from_the_future", "drops_data"])).toEqual(["drops_data", "edits_ci"]);
    expect(riskFlagsOf("edits_ci")).toEqual([]);
  });
  it("withoutRiskFlags removes only the flags and leaves the input alone", () => {
    const a = { activity_type: "tool.call", tool: { name: "Bash", is_mcp: false, flags: ["force_push"] } };
    expect(withoutRiskFlags(a)).toEqual({ activity_type: "tool.call", tool: { name: "Bash", is_mcp: false } });
    expect(a.tool.flags).toEqual(["force_push"]);
    const plain = { tool: { name: "Bash" } };
    expect(withoutRiskFlags(plain)).toBe(plain);
    for (const v of [null, undefined, 3, "x"]) expect(withoutRiskFlags(v)).toBe(v);
  });
  it("is a closed list in the schema", () => {
    const tool = agentActivitySchema.shape.tool;
    expect(tool.safeParse({ name: "Bash", is_mcp: false, flags: ["force_push"] }).success).toBe(true);
    expect(tool.safeParse({ name: "Bash", is_mcp: false, flags: ["rm -rf src"] }).success).toBe(false);
  });
});
