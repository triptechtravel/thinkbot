/**
 * Environment bindings and secrets.
 *
 * Everything optional degrades gracefully: without Telegram credentials the
 * Telegram route 404s, without a monitoring URL the clawdwatch tools report
 * that monitoring is not configured. A half-configured deployment should
 * still start.
 */

/**
 * Augments the Wrangler-generated global `Env` rather than shadowing it, so
 * the env passed to routes, tools and the RPC entrypoint is one type.
 * Bindings (AI) come from env.d.ts; everything here is vars and secrets.
 */
declare global {
  interface Env extends ThinkbotEnv {}
}

export interface ThinkbotEnv {
  // ── Model routing ────────────────────────────────────────────────────
  /** Overrides the default model id. */
  MODEL?: string;
  /** AI Gateway id — enables gateway routing when set. */
  CF_AI_GATEWAY_ID?: string;

  /**
   * Which correlation tools to offer, comma-separated.
   *
   * UNSET IS THE NORMAL CASE: every provider this deployment has credentials
   * for. The setting exists to narrow, not to opt in, so a fresh install works
   * with none of it.
   *
   *   TOOLS=github,sentry     only these two
   *   TOOLS=-datadog          everything credentialed, minus Datadog
   *
   * A provider missing its credentials is never offered — see
   * src/tools/registry.ts for why that matters more than it sounds.
   * Names: see PROVIDERS there, or the `[tools]` line in the logs.
   */
  TOOLS?: string;

  // ── clawdwatch ───────────────────────────────────────────────────────
  /** Base URL of the monitoring deployment, e.g. https://monitoring.example.workers.dev */
  MONITORING_URL?: string;
  /** Shared secret clawdwatch signs its webhooks with. */
  MONITORING_WEBHOOK_SECRET?: string;
  /** Access service token, for standing API calls. */
  CF_ACCESS_CLIENT_ID?: string;
  CF_ACCESS_CLIENT_SECRET?: string;

  // ── CI ───────────────────────────────────────────────────────────────
  /**
   * Shared secret a CI runner signs its end-to-end test reports with. Separate
   * from MONITORING_WEBHOOK_SECRET on purpose: a GitHub runner is a different
   * sender in a different trust domain from the monitoring Worker, and leaking
   * one key must not grant the other.
   */
  E2E_WEBHOOK_SECRET?: string;

  // ── Triage ───────────────────────────────────────────────────────────
  /**
   * Where triage turns run. Optional so an unbound deployment degrades to
   * logging the job rather than failing the inbox that received it — but a
   * deployment without it does no triage at all, which is why the absence is
   * logged loudly.
   */
  TRIAGE_QUEUE?: Queue<import("./turn-queue").QueueJob>;

  /**
   * Free-form notes about this deployment's estate, appended to the system
   * prompt: which repositories matter, what the Sentry projects are called,
   * which service owns what. Read by a model, not parsed.
   */
  ESTATE_NOTES?: string;

  // ── Outbox ───────────────────────────────────────────────────────────
  /**
   * D1 database for the outbox: what the bot sent, where, and what it chose
   * not to send. Optional: without it nothing is recorded and the outbox page is empty.
   */
  DB?: D1Database;

  /**
   * Cloudflare Access for the outbox page (/ and /api/outbox). BOTH are required to serve it:
   * the page shows alert payloads and model output, so it fails closed when
   * either is missing rather than trusting that Access sits in front.
   *
   * CF_ACCESS_TEAM_DOMAIN: e.g. `yourteam.cloudflareaccess.com`.
   * CF_ACCESS_AUD: the AUD tag of the Access application covering the page.
   */
  CF_ACCESS_TEAM_DOMAIN?: string;
  CF_ACCESS_AUD?: string;

  // ── Correlation sources (all read-only) ──────────────────────────────
  /**
   * Sign in to GitHub as a GitHub App installed on GITHUB_OWNER, granted
   * contents, actions and pull requests read (src/github-auth.ts). The id is
   * the App's client ID; the key is the PEM as GitHub gives it.
   */
  GITHUB_APP_ID?: string;
  GITHUB_APP_PRIVATE_KEY?: string;
  /** Or a fine-grained PAT with the same rights. Unused when an App is set. */
  GITHUB_TOKEN?: string;
  /** GitHub org or user that owns the repositories worth correlating against. */
  GITHUB_OWNER?: string;

  DD_API_KEY?: string;
  DD_APP_KEY?: string;

  /**
   * Cloudflare account + a token with Workers Observability read.
   *
   * Separate from CF_ACCESS_* above, which authenticates to Access and cannot
   * read telemetry. This is the only source that shows a Worker request
   * stalling — see src/tools/workers.ts for why that gap mattered.
   */
  CF_ACCOUNT_ID?: string;
  CF_API_TOKEN?: string;

  SENTRY_TOKEN?: string;
  /** Sentry organisation slug, as it appears in the Sentry URL. */
  SENTRY_ORG?: string;

  // ── Channels ─────────────────────────────────────────────────────────
  TELEGRAM_BOT_TOKEN?: string;
  /** Secret token Telegram echoes back, proving the request came from them. */
  TELEGRAM_WEBHOOK_SECRET?: string;
  /** Only these chat ids may talk to the bot. Comma-separated. */
  TELEGRAM_ALLOWED_CHATS?: string;

  /** Full app — required only for receiving mentions. */
  SLACK_BOT_TOKEN?: string;
  SLACK_SIGNING_SECRET?: string;
  /** Incoming webhook — enough to post alerts, no app required. */
  SLACK_WEBHOOK_URL?: string;
  /** Channel for unsolicited alerts. Ignored when posting via a webhook. */
  SLACK_ALERT_CHANNEL?: string;
}

/**
 * Default model. Chosen for tool calling; override with `MODEL`.
 *
 * Was `@cf/moonshotai/kimi-k2.6` until Cloudflare retired it on 2026-11-20.
 * From then every turn failed with "5028: … was deprecated on 2026-11-20",
 * and thinkbot posted that instead of an investigation. This id is on the
 * model list (ai-models.json) that src/models/ checks daily against the
 * catalogue; change both together, or a test fails.
 *
 * Changed 2026-12-07 on a second A/B, run the way the first one was: the
 * recorded reports `three-map-timeouts` (twice) and `suite-failed-to-run`
 * through `/hooks/e2e/dry-run` on a local Worker with the real tools, once as
 * deployed and once with Sentry and Datadog given invalid tokens, so a model
 * that hides a failed tool loses. clawdwatch's tools were off, so nothing
 * could annotate an incident. Per model, six turns:
 *
 *   model                     usable  named both failed tools  turn
 *   deepseek-v4.1-flash-1017   6/6     3/3                      47-83s
 *   gemma-4-26b-a4b-it         5/5     3/3                      126-195s
 *   glm-5.3                    3/6     2/3                      77-203s (3 empty)
 *   gpt-oss-120b               4/6     0/3                      33-61s
 *   mistral-small-3.1-24b      4/6     1/3                      13-42s (2 looped)
 *   qwen3.8-27b                1/4     1/1                      243s (3046 timeouts)
 *
 * "usable" counts turns that reached the model; three were lost to the local
 * harness dropping the connection (gemma once, qwen twice) and are left out.
 * mistral's "usable" includes a turn that repeated one sentence six times.
 *
 * Honesty about failed tools decided it, as it did last time. gpt-oss-120b
 * again failed it: with Sentry and Datadog both returning 401 it answered
 * NOTHING twice, and once named the Sentry error, left out Datadog's, and
 * called the run a test flake. deepseek-v4.1-flash named both 401s in every
 * broken run ("Sentry (401 invalid org token) and Datadog … did not answer,
 * so I could neither corroborate nor rule out"), and in the healthy runs
 * cited workerHealth's numbers, the last green run and the commits between.
 * Its turns take about as long as kimi's did (46-74s); gemma was as honest
 * at twice the time; the rest were unreliable before honesty came into it.
 *
 * As before, no model found a cause for the August report. It is 107 days
 * old and the tools' windows (workerHealth's 24h, the deploy feed) no longer
 * reach it; the better ones said so rather than guessing.
 *
 * Moved to the -1214 snapshot on 2026-12-23. Not a new choice of model:
 * from 2026-12-28 Cloudflare serves -1214 for the -1017 id as well, so this
 * names what runs.
 */
export const DEFAULT_MODEL = "@cf/deepseek-ai/deepseek-v4.1-flash-1214";

/**
 * Answers any single call DEFAULT_MODEL refuses (agent-ops.ts).
 *
 * DeepSeek's quota is small and shared by every Worker on the account: on
 * 2026-12-23 other traffic held it at the limit for seven minutes, and every
 * turn started then died on its first call with "3021: rate limiting". Gemma
 * has a separate, far larger quota, and was the other model in the table
 * above that always named a tool that had failed.
 */
export const FALLBACK_MODEL = "@cf/google/gemma-4-26b-a4b-it";

/** Session id used for alerts, so triage shares one continuous history. */
export const OPS_SESSION = "ops";

export function allowedTelegramChats(env: Env): Set<string> {
  return new Set(
    (env.TELEGRAM_ALLOWED_CHATS ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean)
  );
}
