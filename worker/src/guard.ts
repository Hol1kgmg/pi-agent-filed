/** Only what the container cannot undo: rewriting GitHub, or wiping the branches that live only in the snapshot. */
const BLOCKED: [RegExp, string][] = [
  [/\bgit\b[^;&|\n]*\bpush\b[^;&|\n]*(\s-[A-Za-z]*[fd]|\s--(?:force|delete|mirror|prune)|\s\+\S|\s:\S)/, "a force push or a remote branch deletion"],
  [/\bcurl\b(?=[^;&|\n]*api\.github\.com)[^;&|\n]*(-X\s*DELETE|--request\s+DELETE)/i, "a DELETE request to the GitHub API"],
  // `.` and `*` count too: the daemon's cwd is /workspace.
  [/\brm\s+-[^;&|\n]*?\s(["']?)(?:\/\*?|\/workspace(?:\/\*?)?|\.\/?\*?|\*)\1(?=[\s;&|]|$)/, "deleting / or /workspace"],
];

/** Why the call must not run, or `undefined` when it may. */
export function blocked(name: string, args: { command?: unknown }): string | undefined {
  if (name !== "bash" || typeof args.command !== "string") return undefined;
  const hit = BLOCKED.find(([pattern]) => pattern.test(args.command as string));
  return hit && `Blocked ${hit[1]}. Ask the developer first; they will run it if it is needed.`;
}
