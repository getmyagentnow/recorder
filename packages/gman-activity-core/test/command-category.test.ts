import { describe, expect, it } from "vitest";
import { classifyCommand, COMMAND_CATEGORIES, type CommandCategory } from "../src";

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
  // typecheck
  ["npx tsc --noEmit", "typecheck"],
  ["tsc -p tsconfig.json", "typecheck"],
  ["npm run typecheck", "typecheck"],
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
  ["git log --oneline | head -5", "git"],
  // script
  ['python3 -c "import calc; print(calc.add(2,3))"', "script"],
  ["python manage.py migrate", "script"],
  ["node scripts/seed.js", "script"],
  ["npx tsx scripts/run.ts", "script"],
  ["./scripts/release.sh", "script"],
  ["bash deploy.sh", "script"],
  ["npm run dev", "script"],
  ["yarn start", "script"],
  ["go run .", "script"],
  ["cargo run -- --help", "script"],
  // file
  ["ls -la /home/node/proj", "file"],
  ["cat missing-file.txt", "file"],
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

  it("does not split on operators inside quotes", () => {
    expect(classifyCommand("echo 'npm test && pytest'")).toBe("other");
    expect(classifyCommand('grep "a|b" file')).toBe("file");
  });
});
