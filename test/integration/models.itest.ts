import { describe, expect, it } from "vitest";
import { MODEL_LIST, listedRepos } from "../../src/models/registry";
import { scanRepos } from "../../src/models/drift";
import { retiredModelErrors } from "../../src/models/runtime";

/**
 * The model retirement checks against the real APIs. The workers suite stubs
 * both at their edge, so it proves the logic and nothing about whether
 * Cloudflare and GitHub accept the requests or still answer in that shape.
 *
 *   CF_ACCOUNT_ID=… CF_API_TOKEN=… GITHUB_TOKEN=… npm run test:integration -- models
 *
 * CF_API_TOKEN needs Workers Observability read (thinkbot's own token has it);
 * GITHUB_TOKEN needs contents read on every repo ai-models.json names.
 * Read-only. The catalogue half needs the AI binding, so it is exercised
 * through `wrangler dev --test-scheduled` instead (see the README).
 */

const cf = {
  CF_ACCOUNT_ID: process.env.CF_ACCOUNT_ID,
  CF_API_TOKEN: process.env.CF_API_TOKEN
} as unknown as Env;
const github = process.env.GITHUB_TOKEN;

describe.skipIf(!cf.CF_ACCOUNT_ID || !cf.CF_API_TOKEN)(
  "runtime net against real Worker logs",
  () => {
    it("finds the 2026-11-20 retirements in the logs while they are retained", async () => {
      // Observability keeps 7 days. Until a fix ships, the translations Worker
      // logs the retired doc model on every document chunk; once it has been
      // quiet for a week this finds nothing, which is also a valid answer —
      // so assert the shape, and the content only while there is some.
      const to = Date.now();
      const hits = await retiredModelErrors(cf, to - 7 * 86_400_000, to);
      for (const hit of hits) {
        expect(hit.script).toBeTruthy();
        expect(hit.count).toBeGreaterThanOrEqual(0);
      }
      const translations = hits.find((h) => h.script === "translations");
      if (translations) {
        expect(translations.model).toBe(
          "@cf/deepseek-ai/deepseek-v4-flash-0731"
        );
        expect(translations.deprecatedOn).toBe("2026-11-20");
        expect(translations.count).toBeGreaterThan(0);
      }
      console.log(
        hits.map((h) => `${h.script} ${h.model} ~${h.count}`).join("\n")
      );
    }, 60_000);
  }
);

describe.skipIf(!github)("repo scan against GitHub", () => {
  it("finds every listed model where the list says it is set", async () => {
    const found = await scanRepos(listedRepos(MODEL_LIST), github!);
    const present = new Set(found.map((f) => `${f.repo}|${f.file}|${f.id}`));
    const missing = MODEL_LIST.models
      .map((m) => `${m.repo}|${m.file}|${m.id}`)
      // thinkbot's own entry follows this branch, which GitHub's index of
      // main has not seen until it merges.
      .filter((key) => !key.includes("/thinkbot|"))
      .filter((key) => !present.has(key));
    expect(missing).toEqual([]);
  }, 120_000);
});
