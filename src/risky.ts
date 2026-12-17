/**
 * Changes mate never merges on its own standing authority (yolo), even green and reviewed: dependencies, CI, hooks, deploy and
 * infrastructure. They need the user's yes (`mate merge --approved`). Matched by path, so the rule is the same on every project;
 * auth, payments, migrations and production settings live under project-specific names, so the contract leaves those to judgment.
 */
const RISKY: { why: string; re: RegExp }[] = [
  { why: 'dependencies', re: /(^|\/)(package\.json|package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml|bun\.lockb?|deno\.lock|requirements[^/]*\.txt|pyproject\.toml|poetry\.lock|uv\.lock|Pipfile(\.lock)?|Gemfile(\.lock)?|go\.(mod|sum)|Cargo\.(toml|lock)|composer\.(json|lock)|pom\.xml|build\.gradle(\.kts)?|gradle\.lockfile|[^/]+\.csproj|packages\.lock\.json|Podfile(\.lock)?|pubspec\.(yaml|lock)|mix\.(exs|lock))$/i },
  { why: 'CI', re: /(^|\/)(\.github\/(workflows|actions)\/|\.gitlab-ci\.yml$|\.circleci\/|azure-pipelines\.yml$|Jenkinsfile$|\.buildkite\/)/i },
  { why: 'hooks', re: /(^|\/)(\.husky\/|\.githooks\/|lefthook\.ya?ml$|\.pre-commit-config\.yaml$|\.claude\/settings(\.local)?\.json$|\.codex\/)/i },
  { why: 'deploy or infrastructure', re: /(^|\/)(Dockerfile[^/]*|docker-compose[^/]*\.ya?ml|compose\.ya?ml|vercel\.json|netlify\.toml|fly\.toml|render\.yaml|app\.yaml|Procfile|wrangler\.toml|serverless\.ya?ml|[^/]+\.tf|terraform\/|k8s\/|kubernetes\/|helm\/|\.platform\/|infra\/)/i },
];

/** The risky paths among `files`, each with why. `own` adds the project's own risky path prefixes (its registry's riskyPaths). */
export function riskyChanges(files: readonly string[], own: readonly string[] = []): { file: string; why: string }[] {
  return files.flatMap((file) => {
    const path = file.replaceAll('\\', '/');
    const hit = RISKY.find((r) => r.re.test(path));
    if (hit) return [{ file, why: hit.why }];
    return own.some((p) => path === p.replace(/\/$/, '') || path.startsWith(p.endsWith('/') ? p : `${p}/`)) ? [{ file, why: 'marked risky for this project' }] : [];
  });
}

/** Why a self-merge must wait for the user, or null. */
export function riskyRefusal(what: string, id: string, files: readonly string[], own: readonly string[] = []): string | null {
  const found = riskyChanges(files, own);
  if (!found.length) return null;
  const list = found.map((f) => `${f.file} (${f.why})`).join(', ');
  return `not merging ${what} on my own: it changes ${list}. Changes like these wait for the user's yes; then run mate merge ${id} --approved. Nothing was merged.`;
}
