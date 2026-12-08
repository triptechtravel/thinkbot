/**
 * Has the model list fallen behind the code?
 *
 * The list (`ai-models.json`) is the source of truth, but a hand-kept list
 * goes stale quietly: someone swaps a model constant and the list still
 * watches the old one. So the daily check also searches each listed repo's
 * default branch for `@cf/` ids in production files and reports any that are
 * neither listed nor ignored for that file.
 *
 * Only quoted ids count ('…' or "…"), which is how code sets a model.
 * Comments here name models in backticks, and README prose and benchmark
 * tables are excluded by path, so neither raises a false alarm.
 */

import type { ModelList } from "./registry";

const API = "https://api.github.com";

/** Paths that are not production code. Matched against the repo path. */
const NON_PRODUCTION = [
  /(^|\/)(test|tests|__tests__|bench|benchmark|benchmarks|fixtures|scripts|docs|e2e)\//,
  /\.(test|spec|itest|e2e)\.[cm]?[jt]sx?$/,
  /\.d\.ts$/,
  /\.(md|mdx|txt|csv|lock)$/,
  /(^|\/)package-lock\.json$/,
  /(^|\/)worker-configuration\.d\.ts$/,
  // The list itself: every id in it is quoted, and none of them is code
  // running a model. Thinkbot is a listed repo, so the scan would read it.
  /^ai-models\.json$/
];

const QUOTED_ID = /["'](@(?:cf|hf)\/[\w.-]+\/[\w.-]+)["']/g;

export interface UnlistedReference {
  id: string;
  repo: string;
  file: string;
}

export function isProductionPath(path: string): boolean {
  return !NON_PRODUCTION.some((re) => re.test(path));
}

export function quotedModelIds(source: string): string[] {
  return [...new Set([...source.matchAll(QUOTED_ID)].map((m) => m[1]))];
}

/** References in `found` that the list neither watches nor ignores. */
export function unlisted(
  list: ModelList,
  found: UnlistedReference[]
): UnlistedReference[] {
  const known = new Set(
    [...list.models, ...list.ignore].map((m) => `${m.repo}|${m.file}|${m.id}`)
  );
  return found.filter((f) => !known.has(`${f.repo}|${f.file}|${f.id}`));
}

/**
 * Listed entries whose file no longer names their model: the code moved on
 * and the list did not, so the check is watching a model nothing runs.
 */
export function staleEntries(
  list: ModelList,
  found: UnlistedReference[]
): ModelList["models"] {
  const present = new Set(found.map((f) => `${f.repo}|${f.file}|${f.id}`));
  return list.models.filter((m) => !present.has(`${m.repo}|${m.file}|${m.id}`));
}

interface SearchResponse {
  total_count: number;
  items: Array<{ path: string }>;
}

function headers(token: string): HeadersInit {
  return {
    Authorization: `Bearer ${token}`,
    Accept: "application/vnd.github+json",
    "User-Agent": "thinkbot",
    "X-GitHub-Api-Version": "2022-11-28"
  };
}

/** Production files in `repo` whose text contains `@cf/`. */
async function filesNamingModels(
  repo: string,
  token: string
): Promise<string[]> {
  const q = encodeURIComponent(`"@cf/" repo:${repo}`);
  const response = await fetch(`${API}/search/code?q=${q}&per_page=100`, {
    headers: headers(token)
  });
  if (!response.ok) {
    throw new Error(
      `GitHub code search for ${repo} returned ${response.status}`
    );
  }
  const body = (await response.json()) as SearchResponse;
  return [...new Set(body.items.map((i) => i.path))].filter(isProductionPath);
}

/** The file on the default branch now, or null when it no longer exists. */
async function fileText(repo: string, path: string, token: string) {
  const response = await fetch(
    `${API}/repos/${repo}/contents/${path.split("/").map(encodeURIComponent).join("/")}`,
    { headers: { ...headers(token), Accept: "application/vnd.github.raw" } }
  );
  // Deleted or moved: it names no model. Code search still returns such
  // paths for a while after the change.
  if (response.status === 404) return null;
  if (!response.ok) {
    throw new Error(`GitHub ${repo}/${path} returned ${response.status}`);
  }
  return response.text();
}

/**
 * Every quoted model id in the production files of `repos`.
 *
 * Which files to read: what code search finds, plus every file the list
 * names. Each is then read from the default branch as it is now, never from
 * the search index, which lags a push by minutes to hours. Without the listed
 * files, a list entry for a file the index had not caught up on read as
 * stale. Code search can still miss a brand-new file for a while; that delays
 * an "unlisted" report by a day, it doesn't raise a false one.
 *
 * A repo that cannot be searched throws: a scan that quietly skipped a repo
 * would read as "nothing unlisted".
 */
export async function scanRepos(
  repos: string[],
  token: string,
  listedFiles: Array<{ repo: string; file: string }> = []
): Promise<UnlistedReference[]> {
  const found: UnlistedReference[] = [];
  for (const repo of repos) {
    const files = new Set([
      ...(await filesNamingModels(repo, token)),
      ...listedFiles.filter((f) => f.repo === repo).map((f) => f.file)
    ]);
    for (const file of files) {
      const text = await fileText(repo, file, token);
      if (text === null) continue;
      for (const id of quotedModelIds(text)) found.push({ id, repo, file });
    }
  }
  return found;
}
