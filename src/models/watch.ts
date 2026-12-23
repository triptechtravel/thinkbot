/**
 * Workers AI model retirement alerts: the two scheduled jobs and what they
 * post.
 *
 *   - Daily (`DAILY_CRON`): every model on the list (`ai-models.json`) against
 *     the live catalogue. Retired or carrying a planned deprecation date →
 *     one message naming the model, the repo and file, and what it powers.
 *     The same run reports `@cf/` ids in production code that the list does
 *     not cover, and entries whose file no longer names their model.
 *     Posted when the findings change; an unchanged finding is posted again
 *     only 30, 14, 7 and 1 days before a planned retirement, and weekly while
 *     a listed model is retired (`dailyDecision`).
 *   - Hourly (`HOURLY_CRON`): the runtime net. Any Worker on the account that
 *     logged "<model> was deprecated on <date>" (error 5028) in the last hour.
 *     One message per Worker and model, at most once a day each.
 *
 * Neither job uses a model, so both keep working when thinkbot's own model is
 * the one that was retired, which is how 2026-11-20 went.
 *
 * Posts go where every other unsolicited thinkbot message goes: the Slack
 * incoming webhook (Triptech: #development) or the bot token's
 * SLACK_ALERT_CHANNEL. Every run leaves an outbox row, including the quiet
 * ones, and the outbox is also how repeats are suppressed.
 */

import { canPost, postSlack, slackDestination } from "../channels/slack";
import { githubMissing, githubToken } from "../github-auth";
import { recordOutbox, type OutboxOutcome } from "../outbox/store";
import { readCatalogue, type CatalogueModel } from "./catalogue";
import {
  scanRepos,
  staleEntries,
  unlisted,
  type UnlistedReference
} from "./drift";
import {
  MODEL_LIST,
  listedRepos,
  repoName,
  type ModelEntry,
  type ModelList
} from "./registry";
import { retiredModelErrors, type RuntimeHit } from "./runtime";

/** 20:00 UTC: 8-9am in New Zealand, 6-7am on the Australian east coast. */
export const DAILY_CRON = "0 20 * * *";
export const HOURLY_CRON = "7 * * * *";

/** Overlap the hourly window a little so a late cron misses nothing. */
const RUNTIME_WINDOW_MS = 65 * 60_000;
const RUNTIME_REPEAT_MS = 24 * 60 * 60_000;

const CATALOGUE_URL = "https://developers.cloudflare.com/workers-ai/models/";
const LIST_URL =
  "https://github.com/triptechtravel/thinkbot/blob/main/ai-models.json";

const DAY_MS = 86_400_000;

/** Days before a planned retirement on which an unchanged finding is re-posted. */
export const REMINDER_DAYS = [30, 14, 7, 1];
/** How often an unchanged retired model is re-posted: every call is failing. */
const RETIRED_REMINDER_DAYS = 7;

export type ModelState =
  | { kind: "live" }
  | { kind: "retired"; date: string | null }
  | { kind: "deprecating"; date: string; days: number };

export function modelState(
  catalogue: Map<string, CatalogueModel>,
  id: string,
  today: string
): ModelState {
  const entry = catalogue.get(id);
  if (!entry) return { kind: "retired", date: null };
  const date = entry.deprecationDate;
  if (!date) return { kind: "live" };
  if (date <= today) return { kind: "retired", date };
  const days = Math.round(
    (Date.parse(`${date}T00:00:00Z`) - Date.parse(`${today}T00:00:00Z`)) /
      DAY_MS
  );
  return { kind: "deprecating", date, days };
}

function where(m: { repo: string; file: string }): string {
  return `${repoName(m.repo)} \`${m.file}\``;
}

function entryLine(m: ModelEntry): string {
  const name = m.name === "(literal)" ? "" : ` ${m.name}`;
  return `    • ${where(m)}${name}: ${m.powers}`;
}

function stateText(state: ModelState): string {
  if (state.kind === "retired") {
    return state.date
      ? `retired ${state.date}: every call fails with 5028 (HTTP 410)`
      : "no longer in the Workers AI catalogue: calls will fail";
  }
  if (state.kind === "deprecating") {
    return `deprecated on ${state.date} (in ${state.days} day${state.days === 1 ? "" : "s"})`;
  }
  return "live";
}

export interface DailyFindings {
  retired: Array<{ id: string; state: ModelState; entries: ModelEntry[] }>;
  deprecating: Array<{ id: string; state: ModelState; entries: ModelEntry[] }>;
  unlisted: Array<UnlistedReference & { state: ModelState | null }>;
  stale: ModelEntry[];
  /** Parts of the check that could not run, with why. */
  failed: string[];
}

export function hasFindings(f: DailyFindings): boolean {
  return (
    f.retired.length +
      f.deprecating.length +
      f.unlisted.length +
      f.stale.length +
      f.failed.length >
    0
  );
}

/** The daily check, without side effects. */
export function assessModels(input: {
  list: ModelList;
  catalogue: Map<string, CatalogueModel> | null;
  found: UnlistedReference[] | null;
  today: string;
  failed?: string[];
}): DailyFindings {
  const { list, catalogue, found, today } = input;
  const findings: DailyFindings = {
    retired: [],
    deprecating: [],
    unlisted: [],
    stale: [],
    failed: [...(input.failed ?? [])]
  };

  if (found) findings.stale = staleEntries(list, found);

  if (catalogue) {
    // An entry whose file no longer names the model is reported as stale, not
    // as something the model's retirement will break.
    const current = list.models.filter((m) => !findings.stale.includes(m));
    const ids = [...new Set(current.map((m) => m.id))];
    for (const id of ids) {
      const state = modelState(catalogue, id, today);
      const entries = current.filter((m) => m.id === id);
      if (state.kind === "retired")
        findings.retired.push({ id, state, entries });
      if (state.kind === "deprecating")
        findings.deprecating.push({ id, state, entries });
    }
    findings.deprecating.sort((a, b) =>
      (a.state as { date: string }).date.localeCompare(
        (b.state as { date: string }).date
      )
    );
  }

  if (found) {
    findings.unlisted = unlisted(list, found).map((ref) => ({
      ...ref,
      state: catalogue ? modelState(catalogue, ref.id, today) : null
    }));
  }
  return findings;
}

export function formatDaily(f: DailyFindings): string {
  const counts = [
    f.retired.length && `${f.retired.length} retired`,
    f.deprecating.length && `${f.deprecating.length} deprecating`,
    f.unlisted.length && `${f.unlisted.length} not on the list`,
    f.stale.length &&
      `${f.stale.length} stale list entr${f.stale.length === 1 ? "y" : "ies"}`,
    f.failed.length &&
      `${f.failed.length} check${f.failed.length === 1 ? "" : "s"} failed`
  ].filter(Boolean);

  const lines = [`*Workers AI models: ${counts.join(", ")}* (daily check)`];

  for (const r of f.retired) {
    lines.push(`:rotating_light: \`${r.id}\` ${stateText(r.state)}`);
    lines.push(...r.entries.map(entryLine));
  }
  for (const d of f.deprecating) {
    lines.push(`:hourglass_flowing_sand: \`${d.id}\` ${stateText(d.state)}`);
    lines.push(...d.entries.map(entryLine));
  }
  if (f.unlisted.length > 0) {
    lines.push(
      ":mag: In production code but not on thinkbot's model list, so not watched:"
    );
    for (const u of f.unlisted) {
      const state =
        u.state && u.state.kind !== "live" ? ` (${stateText(u.state)})` : "";
      lines.push(`    • \`${u.id}\` in ${where(u)}${state}`);
    }
  }
  if (f.stale.length > 0) {
    lines.push(
      ":mag: On the list but no longer in that file (update the list):"
    );
    for (const s of f.stale)
      lines.push(`    • \`${s.id}\` ${where(s)} ${s.name}`);
  }
  for (const failure of f.failed) lines.push(`:warning: ${failure}`);

  lines.push(`Replacements: ${CATALOGUE_URL} · The list: ${LIST_URL}`);
  return lines.join("\n");
}

export function formatRuntimeHit(hit: RuntimeHit, list: ModelList): string {
  // Observability counts are sampled, so this is an estimate, and says so.
  const about =
    hit.count > 0
      ? ` (roughly ${Math.round(hit.count)} time${Math.round(hit.count) === 1 ? "" : "s"}, estimated from sampled logs)`
      : "";
  const model = hit.model ? `\`${hit.model}\`` : "a Workers AI model";
  const date = hit.deprecatedOn ? ` (retired ${hit.deprecatedOn})` : "";
  const lines = [
    `:rotating_light: *Worker \`${hit.script}\` is calling a retired Workers AI model* ${model}${date}: logged in the last hour${about}.`
  ];
  const entries = hit.model
    ? list.models.filter((m) => m.id === hit.model)
    : [];
  if (entries.length > 0) {
    lines.push("On the model list as:", ...entries.map(entryLine));
  } else if (hit.model) {
    lines.push(`Not on thinkbot's model list (${LIST_URL}).`);
  }
  if (hit.example) lines.push(`> ${hit.example.replace(/\s+/g, " ")}`);
  lines.push(`Replacements: ${CATALOGUE_URL}`);
  return lines.join("\n");
}

/**
 * What a daily post is about, as stable keys: which models are retired or
 * deprecating (and on what date), which ids are unlisted or stale, which
 * checks failed. Day counts are left out, so tomorrow's run of the same
 * situation has the same signature.
 */
export function findingsSignature(f: DailyFindings): string[] {
  return [
    ...f.retired.map((r) => `retired ${r.id}`),
    ...f.deprecating.map(
      (d) => `deprecating ${d.id} ${(d.state as { date: string }).date}`
    ),
    ...f.unlisted.map((u) => `unlisted ${u.id} ${u.repo} ${u.file}`),
    ...f.stale.map((s) => `stale ${s.id} ${s.repo} ${s.file}`),
    // The reason, not the detail after it: a status code or message that
    // varies run to run is the same failure.
    ...f.failed.map((m) => `failed ${m.split(":")[0]}`)
  ].sort();
}

/** The last daily post, unless an all-clear run came after it. */
export interface LastDailyPost {
  /** YYYY-MM-DD, UTC. */
  date: string;
  signature: string[];
}

export type DailyDecision =
  | { post: true; why: string }
  | { post: false; why: string; sameDay: boolean };

/**
 * Post today? The findings stay until someone changes the code, so posting
 * them every day turns a warning into noise the channel learns to skip. A
 * change always posts; an unchanged finding is re-posted only on the
 * reminder days before a planned retirement, and weekly while a listed model
 * is already retired.
 */
export function dailyDecision(
  findings: DailyFindings,
  today: string,
  last: LastDailyPost | null
): DailyDecision {
  if (!last) return { post: true, why: "new findings" };
  if (last.date === today)
    return { post: false, why: "already posted today", sameDay: true };

  const now = findingsSignature(findings);
  if (now.join("\n") !== last.signature.join("\n"))
    return { post: true, why: "findings changed" };

  const due = findings.deprecating.find((d) =>
    REMINDER_DAYS.includes((d.state as { days: number }).days)
  );
  if (due) {
    const days = (due.state as { days: number }).days;
    return {
      post: true,
      why: `reminder: ${due.id} retires in ${days} day${days === 1 ? "" : "s"}`
    };
  }

  const sinceLast = Math.round(
    (Date.parse(`${today}T00:00:00Z`) - Date.parse(`${last.date}T00:00:00Z`)) /
      DAY_MS
  );
  if (findings.retired.length > 0 && sinceLast >= RETIRED_REMINDER_DAYS)
    return { post: true, why: "weekly reminder: a listed model is retired" };

  return {
    post: false,
    why: `unchanged since ${last.date}`,
    sameDay: false
  };
}

/** The last daily post, or null when there was none or an all-clear followed it. */
async function lastDailyPost(env: Env): Promise<LastDailyPost | null> {
  if (!env.DB) return null;
  try {
    const row = await env.DB.prepare(
      `SELECT at, outcome, context FROM outbox
        WHERE source = 'models' AND trigger LIKE 'daily %'
          AND (outcome = 'posted' OR (outcome = 'silent' AND reason = ?))
        ORDER BY at DESC LIMIT 1`
    )
      .bind(ALL_CLEAR)
      .first<{ at: string; outcome: string; context: string | null }>();
    if (!row || row.outcome !== "posted") return null;
    let signature: string[] = [];
    try {
      const context = JSON.parse(row.context ?? "null") as {
        signature?: unknown;
      } | null;
      if (Array.isArray(context?.signature)) signature = context.signature;
    } catch {
      // A row from before signatures were recorded: treated as different, so
      // the next run posts once and records one.
    }
    return { date: row.at.slice(0, 10), signature };
  } catch (err) {
    // Better a repeat than a missed alert.
    console.error("[models] outbox lookup failed:", err);
    return null;
  }
}

const ALL_CLEAR =
  "every listed model is live, none has a planned deprecation date, and the list matches the code";

/** Was a message with this trigger posted since `sinceMs`? */
async function postedSince(env: Env, trigger: string, sinceMs: number) {
  if (!env.DB) return false;
  try {
    const row = await env.DB.prepare(
      `SELECT 1 AS hit FROM outbox
        WHERE source = 'models' AND trigger = ? AND outcome = 'posted' AND at >= ?
        LIMIT 1`
    )
      .bind(trigger, new Date(sinceMs).toISOString())
      .first();
    return row !== null;
  } catch (err) {
    // Better a repeat than a missed alert.
    console.error("[models] outbox lookup failed:", err);
    return false;
  }
}

async function send(
  env: Env,
  trigger: string,
  text: string,
  context: unknown,
  now: number
): Promise<OutboxOutcome> {
  const channel = env.SLACK_ALERT_CHANNEL ?? "";
  const base = {
    source: "models",
    step: "headline",
    trigger,
    text,
    context
  } as const;
  if (!canPost(env)) {
    console.log(`[models] ${trigger}\n${text}`);
    await recordOutbox(env, { ...base, outcome: "logged" }, now);
    return "logged";
  }
  const destination = slackDestination(env, channel);
  try {
    await postSlack(env, channel, text);
    await recordOutbox(env, { ...base, outcome: "posted", destination }, now);
    return "posted";
  } catch (err) {
    console.error("[models] post failed:", err);
    await recordOutbox(
      env,
      { ...base, outcome: "failed", destination, reason: String(err) },
      now
    );
    return "failed";
  }
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export async function dailyModelCheck(
  env: Env,
  now = Date.now(),
  list: ModelList = MODEL_LIST
): Promise<{ findings: DailyFindings; outcome: OutboxOutcome | "repeat" }> {
  const today = new Date(now).toISOString().slice(0, 10);
  const trigger = `daily ${today}`;
  const failed: string[] = [];

  let catalogue: Map<string, CatalogueModel> | null = null;
  try {
    catalogue = await readCatalogue(env.AI as never);
  } catch (err) {
    failed.push(
      `Could not read the Workers AI catalogue, so no model was checked: ${errorText(err)}`
    );
  }

  let found: UnlistedReference[] | null = null;
  if (githubMissing(env).length === 0) {
    try {
      found = await scanRepos(listedRepos(list), await githubToken(env), [
        ...list.models,
        ...list.ignore
      ]);
    } catch (err) {
      failed.push(
        `Could not scan the repos for models missing from the list: ${errorText(err)}`
      );
    }
  }

  const findings = assessModels({ list, catalogue, found, today, failed });
  const context = {
    listed: list.models.length,
    catalogue: catalogue?.size ?? null,
    scanned: found?.length ?? null
  };

  if (!hasFindings(findings)) {
    console.log(
      `[models] daily: all ${new Set(list.models.map((m) => m.id)).size} listed models live`
    );
    await recordOutbox(
      env,
      {
        source: "models",
        step: "headline",
        trigger,
        outcome: "silent",
        reason: ALL_CLEAR,
        context
      },
      now
    );
    return { findings, outcome: "silent" };
  }

  const decision = dailyDecision(findings, today, await lastDailyPost(env));
  if (!decision.post) {
    // A retried cron on the same day leaves no row; a suppressed repeat on a
    // later day does, so the outbox shows the check ran and why it was quiet.
    if (!decision.sameDay) {
      await recordOutbox(
        env,
        {
          source: "models",
          step: "headline",
          trigger,
          outcome: "silent",
          reason: decision.why,
          context
        },
        now
      );
    }
    return { findings, outcome: "repeat" };
  }
  const outcome = await send(
    env,
    trigger,
    formatDaily(findings),
    { ...context, signature: findingsSignature(findings), why: decision.why },
    now
  );
  return { findings, outcome };
}

export async function runtimeModelCheck(
  env: Env,
  now = Date.now(),
  list: ModelList = MODEL_LIST
): Promise<Array<{ hit: RuntimeHit; outcome: OutboxOutcome | "repeat" }>> {
  if (!env.CF_ACCOUNT_ID || !env.CF_API_TOKEN) {
    console.warn(
      "[models] runtime net off: CF_ACCOUNT_ID and CF_API_TOKEN are not set"
    );
    return [];
  }

  let hits: RuntimeHit[];
  try {
    hits = await retiredModelErrors(env, now - RUNTIME_WINDOW_MS, now);
  } catch (err) {
    // A net that cannot query is no net. Say so, once a day.
    const trigger = "runtime query failed";
    console.error("[models] runtime query failed:", err);
    if (!(await postedSince(env, trigger, now - RUNTIME_REPEAT_MS))) {
      await send(
        env,
        trigger,
        `:warning: thinkbot could not query Workers logs for retired AI models, so that check is not running: ${errorText(err)}`,
        null,
        now
      );
    }
    return [];
  }

  const results: Array<{ hit: RuntimeHit; outcome: OutboxOutcome | "repeat" }> =
    [];
  for (const hit of hits) {
    const trigger = `runtime ${hit.script} ${hit.model ?? "unknown model"}`;
    if (await postedSince(env, trigger, now - RUNTIME_REPEAT_MS)) {
      results.push({ hit, outcome: "repeat" });
      continue;
    }
    const outcome = await send(
      env,
      trigger,
      formatRuntimeHit(hit, list),
      hit,
      now
    );
    results.push({ hit, outcome });
  }
  return results;
}

/** The scheduled entry: which job a cron fire means. */
export async function runModelWatch(env: Env, cron: string, now = Date.now()) {
  if (cron === DAILY_CRON) return dailyModelCheck(env, now);
  if (cron === HOURLY_CRON) return runtimeModelCheck(env, now);
  console.warn(`[models] no job for cron "${cron}"`);
}
