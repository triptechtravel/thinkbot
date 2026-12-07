/**
 * The runtime net: any Worker on the account logging Workers AI's retirement
 * error.
 *
 * When a model is retired, `AI.run` fails with error 5028 (HTTP 410) and the
 * message "5028: <model> was deprecated on <date>. See the model catalog…".
 * The daily catalogue check only knows the models on the list; this catches
 * the rest — a model nobody listed, a Worker in another repo, a call the list
 * got wrong — from the Workers' own logs, through the same observability API
 * and token as the `workerHealth` tool.
 *
 * Counts from that API are sampled, so they are reported as "about".
 */

const API = "https://api.cloudflare.com/client/v4";
const DATASET = "cloudflare-workers";

/** Cloudflare's wording; matched in log messages and in thrown errors. */
export const RETIRED_TEXT = "was deprecated on";

const RETIRED =
  /(@(?:cf|hf)\/[\w.-]+\/[\w.-]+) was deprecated on (\d{4}-\d{2}-\d{2})/;

export interface RuntimeHit {
  script: string;
  /** Null when the sampled events did not name it. */
  model: string | null;
  deprecatedOn: string | null;
  /** Sampled count in the window. */
  count: number;
  /** One message, trimmed, so the alert shows the real text. */
  example: string | null;
}

interface Aggregate {
  groupKey?: string;
  value?: number;
}

/** The fields of an observability event this reads. */
interface TelemetryEvent {
  $metadata?: { message?: unknown; error?: unknown };
}

interface QueryResult {
  calculations?: Array<{ alias?: string; aggregates?: Aggregate[] }>;
  events?: { events?: TelemetryEvent[] };
}

const matchesRetired = [
  {
    key: "$metadata.message",
    operation: "includes",
    value: RETIRED_TEXT,
    type: "string"
  },
  {
    key: "$metadata.error",
    operation: "includes",
    value: RETIRED_TEXT,
    type: "string"
  }
];

async function query(
  env: Env,
  body: Record<string, unknown>
): Promise<QueryResult> {
  const response = await fetch(
    `${API}/accounts/${env.CF_ACCOUNT_ID}/workers/observability/telemetry/query`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${env.CF_API_TOKEN}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify(body)
    }
  );
  const json = (await response.json().catch(() => null)) as {
    success?: boolean;
    errors?: Array<{ message?: string }>;
    result?: QueryResult;
  } | null;
  // The API can answer success:false with an empty error list, so the
  // status code alone is not proof the query ran.
  if (!response.ok || !json?.success) {
    const why =
      json?.errors?.map((e) => e.message).join("; ") || "no reason given";
    throw new Error(
      `Workers observability returned ${response.status}: ${why}`
    );
  }
  return json.result ?? {};
}

export function parseRetired(text: string): {
  model: string;
  deprecatedOn: string;
} | null {
  const match = RETIRED.exec(text);
  return match ? { model: match[1], deprecatedOn: match[2] } : null;
}

function eventText(event: TelemetryEvent): string {
  const meta = event.$metadata ?? {};
  return String(meta.error ?? meta.message ?? "");
}

/**
 * Which Workers logged the retirement error in the window, and for which
 * models. One grouped count, then a small sample of events per Worker to read
 * the model id out of the message.
 */
export async function retiredModelErrors(
  env: Env,
  from: number,
  to: number
): Promise<RuntimeHit[]> {
  if (!env.CF_ACCOUNT_ID || !env.CF_API_TOKEN) {
    throw new Error(
      "Workers observability is not configured: set CF_ACCOUNT_ID and CF_API_TOKEN"
    );
  }

  const counts = await query(env, {
    queryId: "thinkbot-retired-models",
    timeframe: { from, to },
    view: "calculations",
    limit: 100,
    parameters: {
      datasets: [DATASET],
      filterCombination: "or",
      filters: matchesRetired,
      calculations: [{ operator: "count", alias: "hits" }],
      groupBys: [{ type: "string", value: "$workers.scriptName" }]
    }
  });

  const perScript = new Map<string, number>();
  for (const calc of counts.calculations ?? []) {
    if (calc.alias !== "hits") continue;
    for (const a of calc.aggregates ?? []) {
      if (a.groupKey && a.value) {
        perScript.set(a.groupKey, (perScript.get(a.groupKey) ?? 0) + a.value);
      }
    }
  }

  const hits: RuntimeHit[] = [];
  for (const [script, count] of perScript) {
    // A logged message is where Workers usually report a failed AI call; an
    // uncaught throw lands in $metadata.error instead. Sample whichever holds
    // this Worker's hits.
    let events: TelemetryEvent[] = [];
    for (const match of matchesRetired) {
      const sample = await query(env, {
        queryId: "thinkbot-retired-models-sample",
        timeframe: { from, to },
        view: "events",
        limit: 20,
        parameters: {
          datasets: [DATASET],
          filters: [
            {
              key: "$workers.scriptName",
              operation: "eq",
              value: script,
              type: "string"
            },
            match
          ]
        }
      });
      events = sample.events?.events ?? [];
      if (events.length > 0) break;
    }

    const models = new Map<string, RuntimeHit>();
    for (const event of events) {
      const text = eventText(event);
      const parsed = parseRetired(text);
      const key = parsed?.model ?? "";
      if (models.has(key)) continue;
      models.set(key, {
        script,
        model: parsed?.model ?? null,
        deprecatedOn: parsed?.deprecatedOn ?? null,
        count: 0,
        example: text.slice(0, 300) || null
      });
    }
    // The count is per Worker; split it only when one model is named, since
    // the sample cannot say how the rest divide.
    const found = [...models.values()];
    if (found.length === 0) {
      hits.push({
        script,
        model: null,
        deprecatedOn: null,
        count,
        example: null
      });
    } else {
      for (const hit of found) {
        hits.push({ ...hit, count: found.length === 1 ? count : 0 });
      }
    }
  }
  return hits.sort((a, b) => b.count - a.count);
}
