/**
 * HTTP routes for channels and hooks.
 *
 * Every route verifies its caller before doing any work — a public Worker URL
 * is reachable by anyone, and each of these can spend money by invoking a
 * model. Verification failures return 401 with no detail.
 */

import type { AlertEvent } from "clawdwatch";
import { runOpsTurn } from "./agent-ops";
import { DEFAULT_MODEL } from "./config";
import { enqueueTurn } from "./turn-queue";
import { usableFinding } from "./triage-output";
import { selectProviders } from "./tools/registry";
import {
  parseTelegramUpdate,
  telegramConfigured,
  verifyTelegramRequest
} from "./channels/telegram";
import {
  canPost,
  isUrlVerification,
  parseSlackEvent,
  postSlack,
  slackConfigured,
  verifySlackSignature
} from "./channels/slack";
import { describeTarget, sendReply, type ReplyTarget } from "./channels/reply";
import { slackDestination } from "./channels/slack";
import { recordOutbox } from "./outbox/store";
import {
  alertHeadline,
  alertToPrompt,
  inboxConfigured,
  verifyAlert
} from "./hooks/clawdwatch";
import {
  e2eHeadline,
  e2eInboxConfigured,
  e2eToPrompt,
  isE2eReport,
  verifyE2eReport,
  type E2eReport
} from "./hooks/e2e";

const unauthorized = () => new Response("unauthorized", { status: 401 });

/**
 * How long a triage turn gets before its silence is recorded as such. Generous
 * — a turn that makes several tool calls is legitimately slow — but finite, so
 * a hang is a log line rather than nothing at all.
 *
 * Sized for a turn FALLBACK_MODEL answers: measured 2026-12-23 at 45-177s,
 * with one past 200s. The queue consumer itself gets 15 minutes.
 */
const TRIAGE_TIMEOUT_MS = 300_000;
const notConfigured = () => new Response("not configured", { status: 404 });

export async function handleTelegram(
  request: Request,
  env: Env,
  ctx: ExecutionContext
): Promise<Response> {
  if (!telegramConfigured(env)) return notConfigured();
  if (!verifyTelegramRequest(request, env)) return unauthorized();

  const update = await request.json().catch(() => null);
  if (!update) return new Response("bad request", { status: 400 });

  const inbound = parseTelegramUpdate(update as never, env);
  // Nothing to do — an edit, a join, or a chat we do not serve. Telegram
  // retries on non-2xx, so this must still be a 200.
  if (!inbound) return new Response("ok");

  ctx.waitUntil(enqueueTurn(env, { kind: "chat", ...inbound }));
  return new Response("ok");
}

export async function handleSlack(
  request: Request,
  env: Env,
  ctx: ExecutionContext
): Promise<Response> {
  if (!slackConfigured(env)) return notConfigured();

  const body = await request.text();

  const valid = await verifySlackSignature({
    signingSecret: env.SLACK_SIGNING_SECRET!,
    body,
    signature: request.headers.get("X-Slack-Signature"),
    timestamp: request.headers.get("X-Slack-Request-Timestamp")
  });
  if (!valid) return unauthorized();

  const payload = JSON.parse(body);

  // Slack verifies a new endpoint by asking it to echo a challenge.
  const challenge = isUrlVerification(payload);
  if (challenge) return new Response(challenge);

  const inbound = parseSlackEvent(payload);
  if (!inbound) return new Response("ok");

  // Slack retries anything not acknowledged within three seconds, and a retry
  // would run the agent a second time. Ack now, answer later.
  ctx.waitUntil(enqueueTurn(env, { kind: "chat", ...inbound }));
  return new Response("ok");
}

export async function handleMonitoringAlert(
  request: Request,
  env: Env,
  ctx: ExecutionContext
): Promise<Response> {
  if (!inboxConfigured(env)) return notConfigured();

  const body = await request.text();
  if (!(await verifyAlert(request, body, env))) return unauthorized();

  let event: AlertEvent;
  try {
    event = JSON.parse(body) as AlertEvent;
  } catch {
    return new Response("bad request", { status: 400 });
  }

  // Acknowledge immediately: clawdwatch records delivery outcomes, and a slow
  // response here would show up there as a failure. The turn itself runs on
  // the queue, which has minutes rather than the thirty seconds a waitUntil
  // gets after the response.
  ctx.waitUntil(enqueueTurn(env, { kind: "alert", event }));
  return new Response("ok");
}

export async function handleE2eReport(
  request: Request,
  env: Env,
  ctx: ExecutionContext
): Promise<Response> {
  if (!e2eInboxConfigured(env)) return notConfigured();

  const body = await request.text();
  if (!(await verifyE2eReport(request, body, env))) return unauthorized();

  let report: unknown;
  try {
    report = JSON.parse(body);
  } catch {
    return new Response("bad request", { status: 400 });
  }

  // A valid signature proves the sender holds the key, not that it sent a
  // report. Refuse the malformed ones here rather than spending a model turn
  // discovering there is nothing to triage.
  if (!isE2eReport(report)) return new Response("bad request", { status: 400 });

  // Say what failed before returning: one Slack call, and it means the alert
  // does not depend on the queue. The explanation follows from the consumer.
  await announceE2eFailure(env, report);
  ctx.waitUntil(enqueueTurn(env, { kind: "e2e", report }));

  // Acknowledge before triaging. A CI job should not sit waiting on an LLM
  // turn, and a slow answer here would read as a failed notification.
  return new Response("ok");
}

/**
 * Run a triage turn on a report and hand back what it produced, posting
 * nothing.
 *
 * The model half of this Worker had no test of any kind: `routes.e2e.test.ts`
 * mocks `runOpsTurn` outright, so every test here asserts plumbing and none of
 * them can see what the model says. That is how a wall of exclamation marks
 * reached Slack with a green suite.
 *
 * The obvious way to exercise it — post a recorded report at the real inbox —
 * announces a fake incident in the channel every time it runs, which is a
 * habit that ends with a real one being ignored. This route runs the same
 * prompt through the same turn and returns the result to the caller instead.
 *
 * It returns the model's RAW text alongside the text that would have been
 * posted, because the gap between them is the interesting part: a rejected
 * generation and a clean one are both silence from the outside, and only the
 * raw text says which happened. `model` overrides the deployment's model for
 * this turn, so two of them can be compared on the same report.
 *
 * Same secret and same signature as the inbox: it spends model tokens and
 * reaches GitHub, Datadog and Sentry, so it is exactly as sensitive.
 */
export async function handleE2eDryRun(
  request: Request,
  env: Env
): Promise<Response> {
  if (!e2eInboxConfigured(env)) return notConfigured();

  const body = await request.text();
  if (!(await verifyE2eReport(request, body, env))) return unauthorized();

  let report: unknown;
  try {
    report = JSON.parse(body);
  } catch {
    return new Response("bad request", { status: 400 });
  }
  if (!isE2eReport(report)) return new Response("bad request", { status: 400 });

  const model = new URL(request.url).searchParams.get("model") ?? undefined;
  const started = Date.now();
  const result = await runOpsTurn(env, e2eToPrompt(report), { model });
  const verdict = usableFinding(result.text);

  const selection = selectProviders(env);

  return Response.json({
    headline: e2eHeadline(report),
    // Which sources the turn actually had, and why the rest were absent. A
    // finding means something different with five sources than with one, and
    // an adopter wiring this up against their own estate needs to see that
    // their credentials took effect without reading the Worker's logs.
    tools: selection.enabled.map((p) => p.name),
    toolsSkipped: selection.skipped,
    raw: result.text,
    posted: verdict.text,
    reason: verdict.reason ?? null,
    steps: result.steps,
    model: result.model ?? model ?? env.MODEL ?? DEFAULT_MODEL,
    ms: Date.now() - started
  });
}

/**
 * Investigate a failing end-to-end run and post what it found.
 *
 * Unlike `triageAlert`, this ALWAYS posts. There is no other notifier on this
 * path — the workflow's own Slack step was removed when this inbox replaced
 * it — so staying quiet because triage came up empty would turn a failing
 * nightly suite into silence, which is exactly how this went unnoticed for two
 * nights before. The headline is the floor; the triage paragraph is the value
 * added on top of it.
 */
export async function announceE2eFailure(
  env: Env,
  report: E2eReport
): Promise<void> {
  const headline = e2eHeadline(report);
  const base = {
    source: "e2e",
    step: "headline",
    trigger: headline,
    context: report
  } as const;

  if (!canPost(env)) {
    console.log("[e2e]", headline);
    await recordOutbox(env, { ...base, outcome: "logged", text: headline });
    return;
  }

  // Posted in the request itself, not from the queue. It is a single Slack
  // call, so it costs the caller milliseconds, and it means the alert does not
  // depend on the queue being healthy — a backed-up or unbound queue delays
  // the explanation, never the fact that something failed.
  await deliver(env, base, env.SLACK_ALERT_CHANNEL ?? "", headline, null);
}

/**
 * Post to the alert channel and record what happened. Never throws: a
 * failure is logged and lands in the outbox as `failed`.
 */
async function deliver(
  env: Env,
  base: {
    source: "alert" | "e2e";
    step: "headline" | "finding";
    trigger: string;
    context: unknown;
  },
  channel: string,
  text: string,
  turn: TriageTurn | null
): Promise<void> {
  const destination = slackDestination(env, channel);
  const meta = turn ? turnMeta(turn) : {};
  try {
    await postSlack(env, channel, text);
    await recordOutbox(env, {
      ...base,
      ...meta,
      outcome: "posted",
      destination,
      text
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`[${base.source}] posting the ${base.step} failed:`, err);
    await recordOutbox(env, {
      ...base,
      ...meta,
      outcome: "failed",
      destination,
      text,
      reason: message
    });
  }
}

function turnMeta(turn: TriageTurn) {
  return {
    raw: turn.raw,
    model: turn.model,
    steps: turn.steps,
    tools: turn.tools,
    ms: turn.ms
  };
}

/**
 * The triage half of the e2e path, run from the queue consumer.
 *
 * Posts only the finding: `announceE2eFailure` has already said what failed,
 * and repeating it under an explanation reads as two incidents.
 */
export async function triageE2eReport(
  env: Env,
  report: E2eReport
): Promise<void> {
  const turn = await runTriageTurn(env, e2eToPrompt(report), "e2e");
  const base = {
    source: "e2e",
    step: "finding",
    trigger: e2eHeadline(report),
    context: report
  } as const;

  if (!turn.text) {
    await recordOutbox(env, {
      ...base,
      ...turnMeta(turn),
      outcome: "silent",
      reason: turn.reason
    });
    return;
  }

  await deliver(env, base, env.SLACK_ALERT_CHANNEL ?? "", turn.text, turn);
}

/**
 * Answer someone who asked the bot a question.
 *
 * Unlike triage, this always replies. A person is waiting on the other end of
 * a thread, and silence from a bot is indistinguishable from a bot that is
 * broken — which, until the turn moved off `waitUntil`, is what a slow question
 * produced: no answer, no error, nothing to tell them it had even been read.
 */
export async function answerChat(
  env: Env,
  job: { sessionId: string; text: string; target: ReplyTarget }
): Promise<void> {
  const started = Date.now();
  const result = await runOpsTurn(env, job.text).catch((err) => {
    console.error("[chat] turn failed:", job.sessionId, err);
    return null;
  });
  const answer = result?.text?.trim() ?? "";
  const text =
    answer || "I could not finish that one — nothing came back from the model.";

  const entry = {
    source: "chat",
    step: "reply",
    trigger: job.text,
    destination: describeTarget(env, job.target),
    text,
    model: result?.model ?? env.MODEL ?? DEFAULT_MODEL,
    steps: result?.steps ?? null,
    tools: result?.tools ?? null,
    ms: Date.now() - started,
    context: { sessionId: job.sessionId }
  } as const;

  try {
    await sendReply(env, job.target, text);
    await recordOutbox(env, { ...entry, outcome: "posted" });
  } catch (err) {
    console.error("[chat] reply failed:", job.sessionId, err);
    await recordOutbox(env, {
      ...entry,
      outcome: "failed",
      reason: err instanceof Error ? err.message : String(err)
    });
  }
}

/**
 * One triage turn, bounded and reduced to "something worth posting, or not".
 *
 * The bound is smaller than the consumer's own budget on purpose. A turn that
 * runs to the platform limit is killed with no trace at all; one that loses
 * this race leaves a log line saying so, which is the difference between
 * "found nothing" and "never finished".
 */
interface TriageTurn {
  /** What to post, or "" for silence. */
  text: string;
  /** What the model actually wrote. */
  raw: string;
  /** Why `text` is empty or differs from `raw`. */
  reason: string | null;
  model: string;
  steps: number;
  tools: string[];
  ms: number;
}

async function runTriageTurn(
  env: Env,
  prompt: string,
  label: string
): Promise<TriageTurn> {
  const started = Date.now();
  const model = env.MODEL ?? DEFAULT_MODEL;
  const empty = (reason: string): TriageTurn => ({
    text: "",
    raw: "",
    reason,
    model,
    steps: 0,
    tools: [],
    ms: Date.now() - started
  });

  return Promise.race([
    runOpsTurn(env, prompt)
      .then((result): TriageTurn => {
        // A crashed turn (rate limit, retired model) is not a finding. The
        // headline has already said what failed; posting "Could not complete
        // the investigation: 3021 …" under it only adds noise. The outbox
        // keeps the reason.
        if (result.error) return empty(`triage failed: ${result.error}`);
        // Nothing sits between the model and the channel but this. On
        // 2026-08-22 a collapsed generation put 256 exclamation marks under a
        // real incident headline, because the only checks here were "empty"
        // and "the word NOTHING".
        const verdict = usableFinding(result.text);
        if (verdict.reason) {
          console.error(
            `[${label}] output rejected or altered — ${verdict.reason};`,
            `${result.steps} step(s), ${result.text.length} chars:`,
            JSON.stringify(result.text.slice(0, 200))
          );
        }
        return {
          text: verdict.text,
          raw: result.text,
          reason: verdict.reason ?? null,
          model: result.model ?? model,
          steps: result.steps,
          tools: result.tools ?? [],
          ms: Date.now() - started
        };
      })
      .catch((err) => {
        console.error(`[${label}] triage failed:`, err);
        return empty(
          `triage failed: ${err instanceof Error ? err.message : String(err)}`
        );
      }),
    new Promise<TriageTurn>((resolve) =>
      setTimeout(() => {
        console.error(
          `[${label}] triage did not finish within`,
          TRIAGE_TIMEOUT_MS,
          "ms"
        );
        resolve(empty(`did not finish within ${TRIAGE_TIMEOUT_MS / 1000}s`));
      }, TRIAGE_TIMEOUT_MS)
    )
  ]);
}

/**
 * Investigate an alert and post the finding.
 *
 * The transport-agnostic core: reached from the signed HTTP inbox and from the
 * RPC entrypoint alike. It takes an already-trusted event, so it must never
 * assume a signature was checked — over a service binding there is no
 * signature to check, and authenticity comes from the binding itself.
 *
 * No headline is posted: clawdwatch already sent its own alert to the same
 * channel, so a second "X is down" is pure duplication. This adds the one
 * thing clawdwatch cannot — why.
 *
 * Silence is a valid outcome. If triage found nothing, saying nothing is
 * better than posting filler under an incident someone is trying to read.
 */
export async function triageAlert(env: Env, event: AlertEvent): Promise<void> {
  // The prompt asks for the bare word NOTHING when triage came up empty.
  const turn = await runTriageTurn(env, alertToPrompt(event), "alert");
  const base = {
    source: "alert",
    step: "finding",
    trigger: alertHeadline(event),
    context: event
  } as const;

  if (!turn.text) {
    console.log("[alert] triage found nothing to report");
    await recordOutbox(env, {
      ...base,
      ...turnMeta(turn),
      outcome: "silent",
      reason: turn.reason ?? "the model found nothing worth reporting"
    });
    return;
  }

  if (!canPost(env)) {
    console.log("[alert] triage:", turn.text);
    await recordOutbox(env, {
      ...base,
      ...turnMeta(turn),
      outcome: "logged",
      text: turn.text
    });
    return;
  }

  const label = "check" in event ? event.check.name : "monitoring";
  await deliver(
    env,
    base,
    env.SLACK_ALERT_CHANNEL ?? "",
    `*${label}* — ${turn.text}`,
    turn
  );
}
