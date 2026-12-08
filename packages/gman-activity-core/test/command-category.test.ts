import { describe, expect, it } from "vitest";
import { classifyCommand, classifyShellCommand, COMMAND_CATEGORIES, type CommandCategory } from "../src/normalize/command-category";

// Each row: [command, expected category]. Add a row before changing a rule.
const TABLE: Array<[string, CommandCategory]> = [
  // test
  ["npm test", "test"],
  ["npm t", "test"],
  ["npm run test:unit", "test"],
  ["yarn test --watch=false", "test"],
  ["pnpm run e2e", "test"],
  ["bun test", "test"],
  ["npx vitest run", "test"],
  ["npx -y jest --ci", "test"],
  ["./node_modules/.bin/jest src", "test"],
  ["pytest -q tests/", "test"],
  ["python -m pytest -x", "test"],
  ["python3 -m unittest discover", "test"],
  ["uv run pytest", "test"],
  ["poetry run pytest -k slow", "test"],
  ["go test ./...", "test"],
  ["cargo test --workspace", "test"],
  ["cargo nextest run", "test"],
  ["node --test test/", "test"],
  ["deno test -A", "test"],
  ["make test", "test"],
  ["make check", "test"],
  ["bundle exec rspec spec/models", "test"],
  ["mvn -q verify", "test"],
  ["./gradlew test", "test"],
  ["dotnet test", "test"],
  ["npx playwright test", "test"],
  ["CI=1 npm test", "test"],
  ["cd packages/core && npm test", "test"],
  ["npm run build && npm test", "test"],
  ["npm test 2>&1 | tail -20", "test"],
  ["timeout 300 npm test", "test"],
  ["bash -c 'cd app && pytest'", "test"],
  ["pnpm --filter web test", "test"],
  ["pnpm --filter=web test", "test"],
  ["pnpm -r test", "test"],
  ["pnpm -C packages/core test", "test"],
  ["npm --prefix app test", "test"],
  ["npm -w packages/api run test", "test"],
  ["yarn workspace @acme/api test", "test"],
  ["yarn workspaces foreach -A run test", "test"],
  ["pnpm vitest run", "test"],
  ["yarn jest --ci", "test"],
  ["turbo run test", "test"],
  ["turbo test --filter=web", "test"],
  ["npx turbo run build test", "test"],
  ["nx test api", "test"],
  ["nx run api:test", "test"],
  ["nx affected -t test", "test"],
  ["FOO=1 npm test", "test"],
  ["env FOO=1 npm test", "test"],
  ["env -u HOME FOO=1 npm test", "test"],
  ["nice -n 10 npm test", "test"],
  ["timeout -s KILL 60 npm test", "test"],
  ["sudo -u bob npm test", "test"],
  ["npm test > test.log 2>&1", "test"],
  ["npm test |& tee out.log", "test"],
  // typecheck
  ["npx tsc --noEmit", "typecheck"],
  ["tsc -p tsconfig.json", "typecheck"],
  ["npm run typecheck", "typecheck"],
  ["npm run check-types", "typecheck"],
  ["pnpm typecheck:all", "typecheck"],
  ["pnpm type-check", "typecheck"],
  ["mypy src", "typecheck"],
  ["pyright", "typecheck"],
  ["cargo check", "typecheck"],
  ["deno check main.ts", "typecheck"],
  // lint
  ["npx eslint .", "lint"],
  ["npm run lint -- --fix", "lint"],
  ["prettier --check .", "lint"],
  ["ruff check .", "lint"],
  ["cargo clippy -- -D warnings", "lint"],
  ["go vet ./...", "lint"],
  ["yarn format", "lint"],
  ["nx run-many -t lint", "lint"],
  ["nx run-many --targets=lint,format", "lint"],
  ["npm run lint:fix", "lint"],
  // build
  ["npm run build", "build"],
  ["pnpm build", "build"],
  ["next build", "build"],
  ["npx vite build", "build"],
  ["tsc -b", "build"],
  ["go build ./cmd/server", "build"],
  ["cargo build --release", "build"],
  ["make", "build"],
  ["docker build -t app .", "build"],
  ["./gradlew assembleDebug", "build"],
  ["mvn package", "build"],
  ["npm run build:types", "build"],
  ["turbo run build", "build"],
  ["turbo build --filter=web", "build"],
  ["nx build api", "build"],
  ["bun build ./index.ts --outdir dist", "build"],
  ["make -C app -j4 all", "build"],
  ["make -C test", "build"],
  // install
  ["npm install", "install"],
  ["npm ci", "install"],
  ["npm i -D vitest", "install"],
  ["yarn", "install"],
  ["yarn add zod", "install"],
  ["pnpm install --frozen-lockfile", "install"],
  ["pip install -r requirements.txt", "install"],
  ["python -m pip install requests", "install"],
  ["uv sync", "install"],
  ["poetry install", "install"],
  ["go mod tidy", "install"],
  ["cargo add serde", "install"],
  ["bundle install", "install"],
  ["brew install jq", "install"],
  ["sudo apt-get install -y curl", "install"],
  // git
  ["git status", "git"],
  ["git diff HEAD~1", "git"],
  ["git add -A && git commit -m 'x'", "git"],
  ["gh pr create --fill", "git"],
  // heredoc bodies are text, not commands
  ["git commit -F - <<'EOF'\nfix: make npm test pass\n\nnpm test passes now\nEOF", "git"],
  ["gh pr create --body-file - <<'EOF'\nmake build\npytest -q\nEOF", "git"],
  ["git commit -F - <<EOF\nnpm test\nEOF\ngit push", "git"],
  ["git commit -F - <<-EOF\n\tnpm test\n\tEOF", "git"],
  ['git commit -F - << "END"\nrun pytest\nEND', "git"],
  ["cat <<'A' > a.md; cat <<'B' > b.md\npytest\nA\nnpm test\nB", "file"],
  ["cat <<'EOF' > notes.md\npytest is slow\nEOF\nnpm test", "test"],
  ["git log --oneline | head -5", "git"],
  // script
  ['python3 -c "import calc; print(calc.add(2,3))"', "script"],
  ["python manage.py migrate", "script"],
  ["node scripts/seed.js", "script"],
  ["npx tsx scripts/run.ts", "script"],
  ["./scripts/release.sh", "script"],
  ["bash deploy.sh", "script"],
  ["npm run dev", "script"],
  ["npm start", "script"],
  ["yarn start", "script"],
  ["pnpm dev", "script"],
  ["bun index.ts", "script"],
  ["go run .", "script"],
  ["cargo run -- --help", "script"],
  // file
  ["ls -la /home/node/proj", "file"],
  ["cat missing-file.txt", "file"],
  ["cat > notes.md <<'EOF'\npytest is slow\nEOF", "file"],
  ["tr a-z A-Z <<< 'npm test'", "file"],
  ["cat a.txt | grep foo", "file"],
  ["find . -name '*.ts' | wc -l", "file"],
  ["mkdir -p out && cp a b", "file"],
  ["rm -rf dist", "file"],
  ["cd src", "file"],
  ["head -n 20 README.md", "file"],
  ["sed -n 1,40p file.ts", "file"],
  // other
  ["date", "other"],
  ["echo probe-ok", "other"],
  ["curl -s https://example.com | grep title", "other"],
  ["docker run --rm alpine true", "other"],
  ["test -f package.json", "other"],
  ["sleep 5", "other"],
  ["npm view zod version", "other"],
  ["npm publish --dry-run", "other"],
  ["", "other"],
  ["   ", "other"],
];

describe("classifyCommand", () => {
  it.each(TABLE)("%s -> %s", (cmd, want) => {
    expect(classifyCommand(cmd)).toBe(want);
  });

  it("is deterministic and only returns known categories", () => {
    for (const [cmd] of TABLE) {
      const a = classifyCommand(cmd);
      expect(classifyCommand(cmd)).toBe(a);
      expect(COMMAND_CATEGORIES).toContain(a);
    }
  });

  it("never throws on hostile input", () => {
    for (const bad of [null, undefined, 42, {}, [], "'unterminated", '"\\', "&&&&||;;;|", "(".repeat(5000), "a ".repeat(50_000), "\u0000\u0001"]) {
      expect(COMMAND_CATEGORIES).toContain(classifyCommand(bad as unknown));
    }
  });

  // Whether the call's exit code is the status of the categorized command.
  it.each([
    ["npm test", true],
    ["cd app && npm test", true],
    ["npm run build && npm test", true],
    ["FOO=1 npm test > out.log 2>&1", true],
    ["bash -c 'cd app && pytest'", true],
    ["ls && cat missing.txt", true],
    ["npm test 2>&1 | tail -20", false],
    ["npm test | tee log.txt", false],
    ["npm test && echo done", false],
    ["npm test; echo done", false],
    ["npm test || true", false],
    ["npm test &", false],
    ["bash -c 'npm test | tail'", false],
    ["git commit -F - <<'EOF'\nnpm test\nEOF", true],
  ] as Array<[string, boolean]>)("exit code of %j describes the category: %s", (cmd, want) => {
    expect(classifyShellCommand(cmd).exitDescribes).toBe(want);
  });

  it("does not split on operators inside quotes", () => {
    expect(classifyCommand("echo 'npm test && pytest'")).toBe("other");
    expect(classifyCommand('grep "a|b" file')).toBe("file");
  });
});
