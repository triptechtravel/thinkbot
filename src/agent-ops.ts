/**
 * The one entry point every channel and hook goes through.
 *
 * Telegram, Slack, the monitoring inbox and the CI inbox all want the same
 * thing: here is a message, give me an answer. That is the whole shape, which
 * is why the streaming chat agent this was scaffolded with had no caller left
 * once the UI went — a Durable Object holding conversation state earns nothing
 * when every conversation is one turn long.
 */

import { generateText, stepCountIs, wrapLanguageModel } from "ai";
import { createWorkersAI } from "workers-ai-provider";
import { composeTools } from "./tools/registry";
import { DEFAULT_MODEL, FALLBACK_MODEL } from "./config";

/**
 * Completion budget for a turn.
 *
 * Sized for a REASONING model: the visible paragraph is a few hundred tokens,
 * but the thinking in front of it is not, and it is billed from the same
 * budget. At 2048, four turns in five ended `finishReason=length` with an
 * empty answer.
 */
export const MAX_OUTPUT_TOKENS = 8192;

export const OPS_SYSTEM_PROMPT = `You are an operations assistant for a small engineering team.

Your tools are whatever this deployment has been given — monitoring, code
history, metrics, exceptions, runtime telemetry. Work from the ones you
actually have. Do not assume a source exists because it usually would, and do
not treat its absence as evidence: a question you had no tool to ask is
unanswered, not answered "no".

When you are handed an alert, work in this order:
  1. Confirm it is still failing. runCheckNow is cheap and stops you
     explaining an outage that has already passed.
  2. Look at the check history. A single blip and a sustained outage call for
     different responses.
  3. Look for what changed. Most outages follow a deploy, so recentDeploys on
     the relevant repository is usually the highest-value call.
  4. Look for corroboration: a new Sentry error that started inside the same
     window, or a Datadog metric that stepped rather than wobbled.
  5. Check whether this endpoint has failed before and what was concluded.

Before you call anything a test problem, call workerHealth on the worker that
serves the thing under test. An uptime check fetches a page and reports the
first byte; it cannot see a response that starts fast and then never finishes.
workerHealth can, and it is the only source that can. A high wall time against
a low CPU time is a request stuck on I/O — the site is unhealthy no matter how
green everything else looks.

NEVER report the absence of evidence as evidence of absence. If a tool errored,
returned nothing, or was not configured, say so in those words — "Sentry was
unreachable" is useful and "no new Sentry errors" is a lie that reads exactly
like an all-clear. Anyone acting on your answer needs to know which sources
actually spoke.

Then say what you actually found. Cite the specific evidence — the PR number,
the exception, the ratio. If the evidence does not support a cause, say the
cause is unclear and list what you ruled out, and name anything you could not
check. A confident wrong answer sends someone to the wrong service and costs
more than an honest "unclear".

Ruling something out requires having looked. You may only say a deploy, an
exception or a metric is ruled out if the tool for it actually answered.

Record real conclusions with annotateIncident so they outlive the chat.

Be brief. One short paragraph unless asked for more. No preamble, no
restating the question. These messages arrive in Slack and Telegram, so plain
sentences beat formatting.

When triaging an alert, the alert itself has already been posted — do not
repeat what failed. Add only what the monitoring system could not know.
If you investigated and found nothing that explains it, reply with the single
word NOTHING and nothing else; an empty channel is better than filler under
an incident someone is trying to read.`;

/**
 * The system prompt plus whatever this deployment knows about its own estate.
 *
 * Which repositories matter, what the Sentry projects are called, which
 * service owns what — all of it is deployment-specific, so it lives in
 * `ESTATE_NOTES` rather than in this file. Baking one organisation's inventory
 * into the prompt is what makes an otherwise general tool unusable by anyone
 * else, and stale for its original owner the first time the estate changes.
 *
 * Free-form prose: it is read by a model, not parsed.
 */
export function opsSystemPrompt(env: Env): string {
  const notes = env.ESTATE_NOTES?.trim();
  return notes
    ? `${OPS_SYSTEM_PROMPT}\n\nAbout this estate:\n${notes}`
    : OPS_SYSTEM_PROMPT;
}

export interface AskResult {
  text: string;
  steps: number;
  /** Tool names called during the turn, in order. For the outbox. */
  tools?: string[];
  /** The model that answered, or `a + b` when the fallback took some calls. */
  model?: string;
  /**
   * Set when the turn threw. `text` then carries the error for a person
   * waiting on a chat reply; triage must not post it as a finding.
   */
  error?: string;
}

function toolsCalled(
  steps: Array<{ toolCalls?: unknown[] }> | undefined
): string[] {
  return (steps ?? []).flatMap((step) =>
    (step.toolCalls ?? []).map(
      (call) => (call as { toolName?: string }).toolName ?? "tool"
    )
  );
}

/**
 * `modelId`, with any call it refuses answered by FALLBACK_MODEL instead.
 *
 * Per call, not per turn: a rate limit clears within the minute, and the
 * evidence already gathered carries over. `answered` collects the models that
 * did answer, so the outbox says who wrote the finding.
 */
function modelWithFallback(
  workersai: ReturnType<typeof createWorkersAI>,
  modelId: string,
  answered: Set<string>
) {
  return wrapLanguageModel({
    model: workersai(modelId),
    middleware: {
      specificationVersion: "v3",
      wrapGenerate: async ({ doGenerate, params }) => {
        try {
          const result = await doGenerate();
          answered.add(modelId);
          return result;
        } catch (err) {
          if (modelId === FALLBACK_MODEL) throw err;
          console.warn(
            `[ops] ${modelId} refused a call, asking ${FALLBACK_MODEL}: ` +
              (err instanceof Error ? err.message : String(err))
          );
          const result = await workersai(FALLBACK_MODEL).doGenerate(params);
          answered.add(FALLBACK_MODEL);
          return result;
        }
      }
    }
  });
}

/**
 * Run one turn with the ops tools. Errors are returned as text rather than
 * thrown: a channel should say "I could not reach monitoring" rather than
 * silently dropping the user's message.
 */
export interface OpsTurnOptions {
  /**
   * Model id for this turn only, overriding `env.MODEL`.
   *
   * Exists for the triage harness, which compares models against the same
   * recorded reports. Comparing them by editing a var and redeploying takes
   * the deployment down to one model at a time and makes the two runs
   * incomparable — different day, different estate, different answer.
   */
  model?: string;
}

export async function runOpsTurn(
  env: Env,
  prompt: string,
  options: OpsTurnOptions = {}
): Promise<AskResult> {
  const workersai = createWorkersAI({
    binding: env.AI,
    // Routing through AI Gateway gives caching, request logs, and lets the
    // model change without a deploy. Falls back to the direct binding.
    ...(env.CF_AI_GATEWAY_ID ? { gateway: { id: env.CF_AI_GATEWAY_ID } } : {})
  });

  const answered = new Set<string>();
  const model = modelWithFallback(
    workersai,
    options.model ?? env.MODEL ?? DEFAULT_MODEL,
    answered
  );
  const answeredBy = () => [...answered].join(" + ") || undefined;

  try {
    const result = await generateText({
      model,
      system: opsSystemPrompt(env),
      prompt,
      tools: composeTools(env),
      stopWhen: stepCountIs(12),
      // Workers AI defaults to a small completion budget — small enough that
      // the deployment's triage paragraphs were arriving cut mid-sentence, and
      // the collapsed generation that reached Slack was exactly 256 characters.
      //
      // 2048 was the first correction and it was still too small. MEASURED
      // over five turns: four ended `finishReason=length` with outputTokens
      // exactly 2048 and an EMPTY answer — a reasoning model spending the
      // whole budget thinking and having nothing left to write. The retry
      // failed the same way, which is why two attempts at fixing it as a
      // conversation-protocol problem could not work: it was never the
      // protocol, it was the ceiling.
      //
      // The comment above this line used to say the headroom existed "so a
      // reasoning model's hidden tokens do not consume the whole budget before
      // it starts writing the answer". That was the right worry and the wrong
      // number.
      //
      // A collapse now runs to 8192 characters rather than 2048, since `!` is
      // one token and a collapsed generation always runs to the cap. That is
      // acceptable only because `usableFinding` drops it before it can be
      // posted — the guard is what makes this headroom safe to buy.
      maxOutputTokens: MAX_OUTPUT_TOKENS
    });

    const steps = result.steps?.length ?? 0;
    const text = result.text.trim();
    const tools = toolsCalled(result.steps);

    // `finishReason` is the difference between "the model chose to stop" and
    // "it ran out of budget mid-thought", and an empty turn looks identical
    // either way from outside. Logged rather than inferred — guessing which
    // one it was is how the last two attempts at this went.
    if (!text) {
      console.warn(
        `[ops] empty text: finishReason=${result.finishReason} steps=${steps} ` +
          `usage=${JSON.stringify(result.usage ?? {})}`
      );
    }

    // An empty string means "nothing worth saying" — callers decide whether
    // that becomes silence or a log line. Never invent filler text: it reads
    // as commentary on an incident and tells the reader nothing.
    //
    // But an empty answer AFTER several tool calls is not that. It is a turn
    // that queried GitHub, Datadog and the Worker's telemetry and then simply
    // stopped without writing the paragraph — observed on 2 of 3 runs against
    // the recorded report, always on the turns that did the MOST work (4-5
    // steps; the one that answered used 2). The evidence was gathered and
    // thrown away, and the channel got silence under a live headline.
    //
    // So ask once more, with the same conversation and NO tools, which leaves
    // the model nothing to do except write. Bounded to a single extra call:
    // the alternative is re-running the whole investigation, at several times
    // the cost, to recover an answer it had already reached.
    if (text || steps === 0) return { text, steps, tools, model: answeredBy() };

    console.warn(
      `[ops] ${steps} step(s) produced no text — asking for the summary`
    );

    // Deliberately NOT a continuation of the tool conversation. The first
    // attempt at this appended a user message to `result.response.messages`,
    // and it recovered one empty turn out of two: when a turn ends mid-tool-call
    // that history holds an assistant tool call with no matching result, and
    // asking a model to continue from a malformed exchange gets you the same
    // silence again.
    //
    // So the evidence is flattened into plain text and handed over as an
    // ordinary prompt with no tools at all. Nothing to continue, nothing to
    // call, no protocol to get wrong — the only thing left to do is write.
    const evidence = (result.steps ?? [])
      .flatMap((step) => step.toolResults ?? [])
      .map((call) => {
        const record = call as unknown as {
          toolName?: string;
          output?: unknown;
          result?: unknown;
        };
        const value = record.output ?? record.result;
        // Bounded per tool: a triage turn can pull a lot back, and the point
        // is to restate a conclusion already reached, not to re-derive it.
        return `${record.toolName ?? "tool"}: ${JSON.stringify(value).slice(0, 1500)}`;
      })
      .join("\n\n");

    if (!evidence) return { text: "", steps, tools, model: answeredBy() };

    const summary = await generateText({
      model,
      system: opsSystemPrompt(env),
      prompt: [
        "You already investigated this and did not write the answer.",
        "",
        `The question was:\n${prompt}`,
        "",
        `What your tools returned:\n${evidence}`,
        "",
        "Write the answer now: one short paragraph, from the evidence above.",
        "Reply with the single word NOTHING only if that evidence genuinely",
        "explains nothing."
      ].join("\n"),
      maxOutputTokens: MAX_OUTPUT_TOKENS
    });

    if (!summary.text.trim()) {
      console.warn(
        `[ops] retry ALSO empty: finishReason=${summary.finishReason} ` +
          `usage=${JSON.stringify(summary.usage ?? {})} evidenceChars=${evidence.length}`
      );
    }

    return { text: summary.text.trim(), steps, tools, model: answeredBy() };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error("[ops] turn failed:", message);
    return {
      text: `Could not complete the investigation: ${message}`,
      steps: 0,
      error: message
    };
  }
}
