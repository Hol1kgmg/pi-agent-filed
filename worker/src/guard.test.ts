import assert from "node:assert/strict";
import { test } from "node:test";
import { blocked } from "./guard.ts";

const bash = (command: string) => blocked("bash", { command });

test("blocks pushes that rewrite or delete remote branches", () => {
  for (const command of [
    "git push --force origin main",
    "git push -f",
    "git push --force-with-lease origin feature",
    "git push origin +main",
    "git push origin --delete feature",
    "git push origin :feature",
    "cd repo && git push -f origin main",
    "git push -fu origin main",
    "git push --force-if-includes origin main",
    "git push --mirror",
    "git push --prune origin",
  ])
    assert.ok(bash(command), command);
});

test("blocks DELETE requests to the GitHub API", () => {
  assert.ok(bash("curl -X DELETE https://api.github.com/repos/o/r/git/refs/heads/x"));
  assert.ok(bash("curl -s --request DELETE https://api.github.com/repos/o/r"));
});

test("blocks wiping / or /workspace", () => {
  for (const command of [
    "rm -rf /",
    "rm -rf /workspace",
    "rm -fr /workspace/",
    "rm -r -f /",
    'rm -rf "/workspace"',
    "rm -rf /*",
    "rm -rf /workspace/*",
    "cd /workspace && rm -rf .",
    "rm -rf *",
    "rm -rf --no-preserve-root /",
    "rm -rf -- /",
  ])
    assert.ok(bash(command), command);
});

test("allows ordinary work", () => {
  for (const command of [
    "git push origin feature",
    "git push -u origin goal",
    "git push --follow-tags --dry-run origin goal",
    "git commit -m 'fix -f flag'",
    "rm -rf /workspace/repo/node_modules",
    "rm -rf ./dist",
    "rm -rf dist/*",
    "rm -f *.log",
    "curl -X POST https://api.github.com/repos/o/r/pulls",
    "curl -X DELETE http://localhost:3000/items/1",
  ])
    assert.equal(bash(command), undefined, command);
  assert.equal(blocked("write", { command: "git push -f" }), undefined);
});
