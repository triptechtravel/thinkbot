import { describe, it, expect } from "vitest";
import { githubTools } from "../../src/tools/github";

/**
 * The GitHub tools against the real API.
 *
 * Triage asked for "campermate-com" (the Sentry project's slug) when the repo
 * is "campermate.com", got a 404, and wrote "could not query recent PRs". The
 * unit tests prove the lookup is built; this proves GitHub answers it.
 *
 *   GITHUB_TOKEN=… GITHUB_OWNER=triptechtravel npm run test:integration -- github
 *
 * Read-only.
 */

const env = {
  GITHUB_TOKEN: process.env.GITHUB_TOKEN,
  GITHUB_OWNER: process.env.GITHUB_OWNER
} as unknown as Env;

const configured = Boolean(env.GITHUB_TOKEN && env.GITHUB_OWNER);

describe.skipIf(!configured)("recentDeploys against the real API", () => {
  it("resolves a slug-shaped name to the repo it means", async () => {
    const execute = githubTools(env).recentDeploys.execute as unknown as (
      i: unknown,
      o: unknown
    ) => Promise<{ repo: string; resolvedFrom?: string; pushed: unknown[] }>;
    const result = await execute(
      { repo: "campermate-com", withinMinutes: 7 * 24 * 60 },
      {}
    );
    expect(result.repo).toBe(`${env.GITHUB_OWNER}/campermate.com`);
    expect(result.resolvedFrom).toBe("campermate-com");
    // campermate.com takes pushes to main; a week always has some.
    expect(result.pushed.length).toBeGreaterThan(0);
  });
});
