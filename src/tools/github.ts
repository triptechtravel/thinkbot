/**
 * GitHub — "what changed just before this broke?"
 *
 * The single most useful correlation signal: most outages follow a deploy.
 * Returns merged PRs, direct pushes and workflow runs in a window, nothing
 * else.
 */

import { tool } from "ai";
import { z } from "zod";
import { githubMissing, githubToken } from "../github-auth";
import { clip, fetchJson, NotConfiguredError, since } from "./shared";

const API = "https://api.github.com";

interface PullRequest {
  number: number;
  title: string;
  merged_at: string | null;
  user: { login: string } | null;
  html_url: string;
}

interface Commit {
  sha: string;
  html_url: string;
  commit: { message: string; author: { name: string; date: string } | null };
  author: { login: string } | null;
}

interface Repo {
  name: string;
}

/** A repo name with case and punctuation dropped: "campermate-com" and
 * "campermate.com" are the same name to someone reading a Sentry slug. */
const loose = (name: string) => name.toLowerCase().replace(/[^a-z0-9]/g, "");

interface WorkflowRun {
  name: string;
  head_branch: string;
  status: string;
  conclusion: string | null;
  created_at: string;
  html_url: string;
}

function headers(token: string): Record<string, string> {
  return {
    Authorization: `Bearer ${token}`,
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
    "User-Agent": "thinkbot"
  };
}

export function githubTools(env: Env) {
  // Resolved lazily, like the token: a missing owner should surface as a clear
  // "not configured" rather than as `undefined` inside a request URL, which
  // reads as a 404 and sends triage looking for a deleted repo.
  function owner(): string {
    if (!env.GITHUB_OWNER)
      throw new NotConfiguredError("GitHub", "GITHUB_OWNER");
    return env.GITHUB_OWNER;
  }

  async function token(): Promise<string> {
    const [first] = githubMissing(env);
    if (first) throw new NotConfiguredError("GitHub", first);
    return githubToken(env);
  }

  // The model names repos from whatever it has read: the report, a Sentry
  // project slug, a Worker name. A near miss ("campermate-com" for
  // "campermate.com") used to come back as a bare 404, which reads as "can't
  // tell what changed". Resolved once per name per turn.
  const resolved = new Map<string, Promise<string>>();
  function resolveRepo(requested: string): Promise<string> {
    // "owner/name" is accepted too; the owner is always GITHUB_OWNER.
    const name = requested.split("/").pop()!.trim();
    let found = resolved.get(name);
    if (!found) {
      found = lookUp(name);
      resolved.set(name, found);
    }
    return found;
  }
  async function lookUp(name: string): Promise<string> {
    const direct = await fetch(`${API}/repos/${owner()}/${name}`, {
      headers: headers(await token())
    });
    if (direct.ok) return name;
    if (direct.status !== 404)
      throw new Error(`GitHub repo lookup returned ${direct.status}`);
    const repos = await fetchJson<Repo[]>(
      `${API}/orgs/${owner()}/repos?per_page=100&sort=pushed`,
      { headers: headers(await token()) },
      "GitHub repos"
    );
    const match = repos.find((r) => loose(r.name) === loose(name));
    if (match) return match.name;
    const near = repos
      .map((r) => r.name)
      .filter((n) => loose(n).includes(loose(name).slice(0, 6)))
      .slice(0, 8);
    throw new Error(
      `No repository "${name}" in ${owner()}.` +
        (near.length ? ` Similar: ${near.join(", ")}.` : "")
    );
  }

  return {
    recentDeploys: tool({
      description:
        "Pull requests merged, and commits pushed straight to the default branch, recently in a repository. Use this first when something breaks — most outages follow a deploy. Returns what changed, when, and by whom.",
      inputSchema: z.object({
        repo: z
          .string()
          .describe('Repository name without the owner, e.g. "api-server"'),
        withinMinutes: z
          .number()
          .optional()
          .describe("How far back to look. Default 120.")
      }),
      execute: async ({ repo: requested, withinMinutes = 120 }) => {
        const cutoff = since(withinMinutes);
        const repo = await resolveRepo(requested);
        // Closed PRs sorted by update time; merged ones are a subset. Commits
        // on the default branch catch what was pushed without a PR, which a
        // PR list never shows.
        const auth = { headers: headers(await token()) };
        const [prs, commits] = await Promise.all([
          fetchJson<PullRequest[]>(
            `${API}/repos/${owner()}/${repo}/pulls?state=closed&sort=updated&direction=desc&per_page=20`,
            auth,
            "GitHub pulls"
          ),
          fetchJson<Commit[]>(
            `${API}/repos/${owner()}/${repo}/commits?since=${encodeURIComponent(cutoff)}&per_page=20`,
            auth,
            "GitHub commits"
          )
        ]);

        const merged = prs
          .filter((p) => p.merged_at && p.merged_at >= cutoff)
          .map((p) => ({
            number: p.number,
            title: clip(p.title, 120),
            mergedAt: p.merged_at,
            author: p.user?.login ?? null,
            url: p.html_url
          }));

        // A PR's merge commit is already listed above as the PR.
        const pushed = commits
          .filter((c) => !/^Merge pull request #\d+/.test(c.commit.message))
          .map((c) => ({
            sha: c.sha.slice(0, 9),
            message: clip(c.commit.message.split("\n")[0], 120),
            at: c.commit.author?.date ?? null,
            author: c.author?.login ?? c.commit.author?.name ?? null,
            url: c.html_url
          }));

        return {
          repo: `${owner()}/${repo}`,
          ...(repo !== requested.split("/").pop()!.trim() && {
            resolvedFrom: requested
          }),
          windowMinutes: withinMinutes,
          merged,
          pushed,
          note:
            merged.length === 0 && pushed.length === 0
              ? "Nothing merged or pushed in this window."
              : undefined
        };
      }
    }),

    recentWorkflowRuns: tool({
      description:
        "Recent CI/deploy workflow runs for a repository. Use when a deploy may have failed or partially applied, rather than a code change being at fault.",
      inputSchema: z.object({
        repo: z.string(),
        withinMinutes: z.number().optional().describe("Default 120."),
        onlyFailures: z.boolean().optional()
      }),
      execute: async ({
        repo: requested,
        withinMinutes = 120,
        onlyFailures = false
      }) => {
        const cutoff = since(withinMinutes);
        const repo = await resolveRepo(requested);
        const data = await fetchJson<{ workflow_runs: WorkflowRun[] }>(
          `${API}/repos/${owner()}/${repo}/actions/runs?per_page=20`,
          { headers: headers(await token()) },
          "GitHub workflow runs"
        );

        const runs = data.workflow_runs
          .filter((r) => r.created_at >= cutoff)
          .filter((r) => !onlyFailures || r.conclusion === "failure")
          .map((r) => ({
            name: r.name,
            branch: r.head_branch,
            status: r.status,
            conclusion: r.conclusion,
            at: r.created_at,
            url: r.html_url
          }));

        return {
          repo: `${owner()}/${repo}`,
          windowMinutes: withinMinutes,
          runs
        };
      }
    })
  };
}
