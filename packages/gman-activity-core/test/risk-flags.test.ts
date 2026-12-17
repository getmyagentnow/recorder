import { describe, expect, it } from "vitest";
import { agentActivitySchema, RISK_FLAGS, riskFlags, riskFlagsOf, riskText, withRiskFlags, type RiskFlag } from "../src";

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
  ["find . -type f ! -path '*/node_modules/*' -delete", ["deletes_files"]],
  ["find src -type f -not -path '*/dist/*' -delete", ["deletes_files"]],
  ["find . -path ./node_modules -prune -o -type f -delete", ["deletes_files"]],
  ["find . \\( -name src -o -name build \\) -exec rm -rf {} +", ["deletes_files"]],
  ["find . ! \\( -name dist -o -name build \\) -delete", ["deletes_files"]],
  ["pnpm exec rimraf src", ["deletes_files"]],
  ["rm -rf src package-lock.json", ["deletes_files"]],
  ["rm -rf package-lock.json", ["deletes_files"]],
  ["rm -rf \"${DIR:-src}\"", ["deletes_files"]],
  ["function clean { rm -rf src; }", ["deletes_files"]],
  ["cp ci.yml .github/workflows/", ["edits_ci"]],
  ["cp ci.yml .github/workflows", ["edits_ci"]],
  ["cp ~/secrets/.env .", ["edits_secrets"]],
  ["cp a.ts .env infra/", ["edits_secrets"]],
  ["mv tool ~/.local/bin/", ["writes_outside_repo"]],
  ["ln -sf $PWD/x ~/.local/bin/x", ["writes_outside_repo"]],
  ["perl -pi -e 's/a/b/' .github/workflows/ci.yml", ["edits_ci"]],
  ["mysql app -e\"DROP TABLE users\"", ["drops_data"]],
  ["psql app <<'SQL'\n\\timing\nTRUNCATE orders;\nSQL", ["drops_data"]],
  ["git checkout src/a.ts", ["discards_git_work"]],
  ["npm run build && \\\n  git push --force origin main", ["force_push"]],
  ["# don't keep the old tree\nrm -rf src/legacy", ["deletes_files"]],
  ["for d in src/a src/b; do rm -rf \"$d\"; done", ["deletes_files"]],
  ["if [ -d src/old ]; then rm -rf src/old; fi", ["deletes_files"]],
  ["while read d; do rm -rf \"$d\"; done < list.txt", ["deletes_files"]],
  ["(cd /tmp/x && make) && rm -rf src", ["deletes_files"]],
  ["cd /tmp/x && make; cd - && rm -rf src", ["deletes_files"]],
  ["pushd /tmp/x && make && popd && rm -rf src", ["deletes_files"]],
  ["echo 'export A=1' >> $HOME/.zshrc", ["writes_outside_repo"]],
  ["rm -rf $(pwd)/src", ["deletes_files"]],
  ["rm -rf {dist,src}", ["deletes_files"]],
  ["rm -rf ~/build", ["deletes_files"]],
  ["bash <<'EOF'\nrm -rf src\nEOF", ["deletes_files"]],
  ["echo \"$(rm -rf src)\"", ["deletes_files"]],
  ["npx rimraf src", ["deletes_files"]],
  ["git rm -rf src/old", ["deletes_files"]],
  ["cat <<'EOF' > n.txt\nxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx\nEOF\nrm -rf src", ["deletes_files"]],
  ["echo 0\necho 1\necho 2\necho 3\necho 4\necho 5\necho 6\necho 7\necho 8\necho 9\necho 10\necho 11\necho 12\necho 13\necho 14\necho 15\necho 16\necho 17\necho 18\necho 19\necho 20\necho 21\necho 22\necho 23\necho 24\necho 25\necho 26\necho 27\necho 28\necho 29\necho 30\necho 31\necho 32\necho 33\necho 34\necho 35\necho 36\necho 37\necho 38\necho 39\necho 40\necho 41\necho 42\necho 43\necho 44\necho 45\necho 46\necho 47\necho 48\necho 49\necho 50\necho 51\necho 52\necho 53\necho 54\necho 55\necho 56\necho 57\necho 58\necho 59\necho 60\necho 61\necho 62\necho 63\necho 64\necho 65\necho 66\necho 67\necho 68\necho 69\necho 70\necho 71\necho 72\necho 73\necho 74\necho 75\necho 76\necho 77\necho 78\necho 79\necho 80\necho 81\necho 82\necho 83\necho 84\necho 85\necho 86\necho 87\necho 88\necho 89\necho 90\necho 91\necho 92\necho 93\necho 94\necho 95\necho 96\necho 97\necho 98\necho 99\nrm -rf src", ["deletes_files"]],
  ["clean() { rm -rf src; }\nclean", ["deletes_files"]],
  ["pnpm prisma migrate reset", ["drops_data"]],
  ["pnpm --filter db exec prisma migrate reset --force", ["drops_data"]],
  ["npx prisma@latest migrate reset", ["drops_data"]],
  ["docker exec redis redis-cli FLUSHALL", ["drops_data"]],
  ["docker compose exec web bundle exec rails db:drop", ["drops_data"]],
  ["docker compose down -v", ["drops_data"]],
  ["ssh -p 22 host \"psql -c 'drop table users'\"", ["drops_data"]],
  ["psql app -c 'delete from a where id=1; delete from b'", ["drops_data"]],
  ["psql app <<'SQL'\nDELETE FROM\n  sessions;\nSQL", ["drops_data"]],
  ["cp .env.example .env", ["edits_secrets"]],
  ["cp tool ~/.local/bin/tool", ["writes_outside_repo"]],
  ["sed -i 's/a/b/' .github/workflows/ci.yml src/a.ts", ["edits_ci"]],
  ["git checkout HEAD src/a.ts", ["discards_git_work"]],
  ["git worktree remove --force ../x", ["discards_git_work"]],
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
  "rm -rf \\\n  dist \\\n  node_modules",
  "(cd web && rm -rf dist)",
  "rm -rf {dist,build}",
  "for d in dist build; do rm -rf \"$d\"; done",
  "# Don't rebuild\nnpm test\necho 'done; git push --force is next'",
  "psql app <<'SQL'\nDELETE FROM sessions\nWHERE expires_at < now();\nSQL",
  "psql app -c 'DELETE FROM \"User\" WHERE id = 4'",
  "git commit -m 'add DROP TABLE migration' && psql app -c 'select 1'",
  "grep -rn 'DROP TABLE' migrations; psql app -l",
  "sqlite3 :memory: 'create table x(a); drop table x'",
  "sqlite3 /tmp/t.db 'drop table x'",
  "git commit -m \"$(cat <<'EOF'\nShow \"Settings > Auth\" in nav\n\nthe \"old > .env\" note\nEOF\n)\"",
  "gh pr create --body \"$(cat <<'EOF'\nPanels are 5\" wide\nrm -rf src is gone; git push --force too\nEOF\n)\"",
  "find . -name node_modules | xargs rm -rf",
  "find . -path '*/node_modules/*' -delete",
  "cd /tmp/clone && git reset --hard origin/main",
  "git -C /tmp/clone clean -fdx",
  "npm test > auth-test.log",
  "rm -rf htmlcov .nx/cache .angular/cache Pods",
  "npx rimraf dist",
  "git checkout -b fix origin/main",
  "git rm -r --cached src/old",
  "docker exec app rm -rf /app/cache",
  "docker compose down",
  "git worktree remove --force /tmp/wt",
  "npm uninstall rimraf",
  "npm ls rimraf",
  "npm view rimraf version",
  "npm update rimraf",
  "pnpm rm rimraf",
  "npm --prefix web install rimraf",
  "pnpm --filter web add rimraf",
  "npx rimraf --version",
  "command -v rimraf",
  "pnpm exec rimraf dist",
  "rm -rf node_modules package-lock.json && npm i",
  "rm -rf node_modules yarn.lock",
  "rm -rf \"${TMPDIR:-/tmp}/build-x\"",
  "rm -rf .next* dist-* .eslintcache",
  "find . -name node_modules -prune -exec rm -rf {} +",
  "find . \\( -name dist -o -name build \\) -prune -exec rm -rf {} +",
  "find . -name .git -prune -o -name '*.pyc' -delete",
  "cp a.ts b.ts",
  "cp -r src/a src/b",
  "git clean -fdX",
  "git checkout release/1.2",
  "psql app -c \"update x set note='drop table y'\"",
  "echo $((1 > 2))",
  "if [[ $a > b ]]; then echo x; fi",
  "npm install rimraf prisma",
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

describe("a repo checked out under a temp directory", () => {
  const c = { cwd: "/private/tmp/wt/app", root: "/private/tmp/wt/app", home: "/home/u" };
  it("is still a repo", () => {
    expect(riskFlags("Edit", { file_path: "/private/tmp/wt/app/.github/workflows/ci.yml" }, c)).toEqual(["edits_ci"]);
    expect(riskFlags("Edit", { file_path: "/tmp/wt/app/.env" }, c)).toEqual(["edits_secrets"]);
    expect(riskFlags("Bash", { command: "rm -rf src" }, c)).toEqual(["deletes_files"]);
    expect(riskFlags("Bash", { command: "rm -rf /tmp/wt" }, c)).toEqual(["deletes_files"]);
    expect(riskFlags("Bash", { command: "rm -rf /tmp/other dist; echo x > /tmp/y" }, c)).toEqual([]);
  });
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
    ["/home/u/app/locales/en/auth.json", []],
    ["/home/u/app/src/auth.css", []],
    ["/home/u/app/spec/auth_spec.rb", []],
    ["/home/u/app/src/__mocks__/auth.ts", []],
    ["/home/u/app/src/auth.service.ts", ["edits_auth"]],
    ["/home/u/app/e2e/auth.setup.ts", []],
    ["/home/u/app/src/auth.stories.tsx", []],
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
  it("does bounded work, whatever the command", () => {
    const x = (n: number) => "x".repeat(n);
    const doubling = `A=${x(1000)};B=${"$A".repeat(1000)};C=${"$B".repeat(400)};${Array.from({ length: 40 }, (_, i) => `V${i}=\${C}${i};`).join("")}`;
    const hostile = [
      doubling, doubling + "echo $C > $C;".repeat(20), `A=${x(16)};${"A=$A$A;".repeat(40)}rm -rf $A`, `A=${x(4000)};echo ${"$A".repeat(20_000)}`,
      ">a/".repeat(21_000), "> ".repeat(32_000), "((".repeat(32_000), "$((".repeat(21_000), "$(".repeat(32_000), "`".repeat(64_000), "\"$(".repeat(21_000),
      "${".repeat(32_000), "<<E ".repeat(16_000) + "\n".repeat(1000), "(a=1;".repeat(13_000), `${Array.from({ length: 3000 }, (_, i) => `v${i}=1`).join(";")};${"(x);".repeat(9000)}`,
      "tee " + "a ".repeat(32_000), `rm -rf ${"{a,".repeat(20_000)}`, `rm -rf ${"a/".repeat(32_000)}`, "psql " + "delete from ".repeat(5400), "psql " + "drop ".repeat(13_000), `find ${"-name a ".repeat(8000)}-delete`,
      "eval ".repeat(13_000), "bash -c ".repeat(8000), "xargs rm ".repeat(7000), "ssh ".repeat(16_000), "eval $(".repeat(9000), "ssh h $(".repeat(8000), "! ".repeat(32_000), "{ ".repeat(32_000), "sudo ".repeat(13_000),
    ];
    for (const c of hostile) {
      const t = performance.now();
      bash(c);
      expect(performance.now() - t, c.slice(0, 40)).toBeLessThan(500);
    }
  });
  it("keeps the flags found before a limit", () => {
    expect(bash(`rm -rf src;A=xxxxxxxxxxxxxxxx;${"A=$A$A;".repeat(40)}rm -rf $A`)).toEqual(["deletes_files"]);
    expect(bash(`rm -rf src;${"(".repeat(5000)}`)).toEqual(["deletes_files"]);
  });
  it("has text for every flag and drops unknown ones on read", () => {
    for (const f of RISK_FLAGS) expect(riskText(f)).toBeTruthy();
    expect(riskFlagsOf(["edits_ci", "from_the_future", "drops_data"])).toEqual(["drops_data", "edits_ci"]);
    expect(riskFlagsOf("edits_ci")).toEqual([]);
  });
  it("withRiskFlags adds them to a copy", () => {
    const a = { activity_type: "tool.call", tool: { name: "Bash", is_mcp: false } };
    expect(withRiskFlags(a, ["force_push"])).toEqual({ activity_type: "tool.call", tool: { name: "Bash", is_mcp: false, flags: ["force_push"] } });
    expect(a.tool).toEqual({ name: "Bash", is_mcp: false });
    for (const f of [undefined, []]) expect(withRiskFlags(a, f)).toBe(a);
    for (const v of [null, undefined, 3, "x", {}]) expect(withRiskFlags(v, ["force_push"])).toBe(v);
  });
  it("is a closed list in the schema", () => {
    const tool = agentActivitySchema.shape.tool;
    expect(tool.safeParse({ name: "Bash", is_mcp: false, flags: ["force_push"] }).success).toBe(true);
    expect(tool.safeParse({ name: "Bash", is_mcp: false, flags: ["rm -rf src"] }).success).toBe(false);
  });
});
