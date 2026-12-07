import {
  createExecutionContext,
  createScheduledController,
  env,
  waitOnExecutionContext
} from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The model retirement checks inside workerd, on a real D1 with the shipped
// migrations: the scheduled entry point, the outbox writes and the outbox
// lookup that keeps a failing Worker from posting every hour. The outside
// world — the AI catalogue, GitHub, Workers observability and Slack — is
// stubbed at its edge, with the shapes those APIs returned on 2026-12-07.

const { dailyModelCheck, runtimeModelCheck, DAILY_CRON, HOURLY_CRON } =
  await import("../../src/models/watch");
const { MODEL_LIST } = await import("../../src/models/registry");
const { listOutbox } = await import("../../src/outbox/store");
const worker = (await import("../../src/server")).default;

/** Fire the Worker's own scheduled handler, as the cron trigger does. */
async function fire(cron: string) {
  const ctx = createExecutionContext();
  await worker.scheduled(
    createScheduledController({ cron, scheduledTime: NOW }),
    env as unknown as Env,
    ctx
  );
  await waitOnExecutionContext(ctx);
}

const NOW = Date.parse("2026-12-07T20:00:00Z");
// Retire whatever the doc translation entry runs, as 2026-11-20 did.
const DOC_MODEL = MODEL_LIST.models.find(
  (m) => m.name === "DOC_TRANSLATION_MODEL"
)!.id;

/** Everything listed is live, except the doc translation model. */
function catalogue() {
  const live = new Set(MODEL_LIST.models.map((m) => m.id));
  live.delete(DOC_MODEL);
  return [
    ...[...live].map((name) => ({ name, properties: [] })),
    {
      name: DOC_MODEL,
      properties: [
        { property_id: "planned_deprecation_date", value: "2026-11-20" }
      ]
    },
    // Padding past the plausibility floor, as the real catalogue would be.
    ...Array.from({ length: 20 }, (_, i) => ({
      name: `@cf/other/m${i}`,
      properties: []
    }))
  ];
}

let modelsCalls: unknown[] = [];
const AI = {
  models: async (params: unknown) => {
    modelsCalls.push(params);
    return catalogue();
  }
};

let slackPosts: string[] = [];
let observabilityBodies: any[] = [];

/** Code search is behind the default branch: it finds no files at all. */
let searchLags = false;
/** A path code search still returns after the file was deleted. */
const DELETED = "lib/removed.ts";

/** What the code search and file reads return: the list, as it is in code. */
function githubAnswer(url: URL): Response {
  if (url.pathname === "/search/code") {
    if (searchLags) return Response.json({ total_count: 0, items: [] });
    const repo = /repo:(\S+)/.exec(url.searchParams.get("q") ?? "")?.[1];
    const files = MODEL_LIST.models
      .filter((m) => m.repo === repo)
      .map((m) => m.file);
    return Response.json({
      total_count: files.length,
      items: [...files, "test/bench/x.itest.ts", DELETED].map((path) => ({
        path
      }))
    });
  }
  const match = /^\/repos\/([^/]+\/[^/]+)\/contents\/(.+)$/.exec(url.pathname);
  if (match) {
    const [, repo, file] = match;
    if (decodeURIComponent(file) === DELETED)
      return new Response("Not Found", { status: 404 });
    const ids = MODEL_LIST.models
      .filter((m) => m.repo === repo && m.file === decodeURIComponent(file))
      .map((m) => `export const M = "${m.id}";`);
    return new Response(ids.join("\n"));
  }
  return new Response("not found", { status: 404 });
}

function observabilityAnswer(body: any): Response {
  observabilityBodies.push(body);
  if (body.view === "calculations") {
    return Response.json({
      success: true,
      errors: [],
      result: {
        calculations: [
          {
            alias: "hits",
            aggregates: [{ groupKey: "translations", value: 230 }]
          }
        ]
      }
    });
  }
  return Response.json({
    success: true,
    errors: [],
    result: {
      events: {
        events: [
          {
            $workers: { scriptName: "translations" },
            $metadata: {
              message: `[ai-document-translate] hi chunk failed, keeping English: 5028: ${DOC_MODEL} was deprecated on 2026-11-20. See the model catalog for alternatives: https://developers.cloudflare.com/workers-ai/models/`
            }
          }
        ]
      }
    }
  });
}

const withEnv = (extra: Record<string, unknown> = {}) =>
  ({
    ...env,
    AI,
    GITHUB_TOKEN: "ghp_test",
    CF_ACCOUNT_ID: "acct",
    CF_API_TOKEN: "cf_test",
    ...extra
  }) as unknown as Env;

beforeEach(async () => {
  await env.DB.prepare("DELETE FROM outbox").run();
  slackPosts = [];
  searchLags = false;
  observabilityBodies = [];
  modelsCalls = [];
  vi.stubGlobal(
    "fetch",
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input instanceof Request ? input.url : input));
      if (url.hostname === "hooks.slack.com") {
        slackPosts.push(JSON.parse(String(init?.body)).text);
        return new Response("ok");
      }
      if (url.hostname === "api.github.com") return githubAnswer(url);
      if (url.hostname === "api.cloudflare.com") {
        return observabilityAnswer(JSON.parse(String(init?.body)));
      }
      return new Response("unexpected fetch", { status: 599 });
    }
  );
});

afterEach(() => vi.unstubAllGlobals());

describe("daily catalogue check", () => {
  it("posts the retired model with where it is set and what it powers, once a day", async () => {
    const first = await dailyModelCheck(withEnv(), NOW);
    expect(first.outcome).toBe("posted");
    expect(modelsCalls).toEqual([{ per_page: 1000, include_deprecated: true }]);

    expect(slackPosts).toHaveLength(1);
    const text = slackPosts[0];
    expect(text).toContain("*Workers AI models: 1 retired* (daily check)");
    expect(text).toContain(`\`${DOC_MODEL}\` retired 2026-11-20`);
    expect(text).toContain(
      "cloudflare-worker-functions `shared/src/document-translate.ts` DOC_TRANSLATION_MODEL: long-form document translation"
    );
    // The list matched the code, so nothing else is reported.
    expect(text).not.toContain("not on thinkbot's model list");

    const [row] = await listOutbox(env.DB, { source: "models" });
    expect(row).toMatchObject({
      source: "models",
      outcome: "posted",
      trigger: "daily 2026-12-07",
      destination: "Slack (incoming webhook's channel)"
    });

    // A second fire the same day (a retried cron) does not post again.
    const again = await dailyModelCheck(withEnv(), NOW + 60_000);
    expect(again.outcome).toBe("repeat");
    expect(slackPosts).toHaveLength(1);
  });

  it("stays quiet on later days while nothing changes, and re-posts a retired model weekly", async () => {
    const DAY = 86_400_000;
    expect((await dailyModelCheck(withEnv(), NOW)).outcome).toBe("posted");
    for (let d = 1; d < 7; d++) {
      expect((await dailyModelCheck(withEnv(), NOW + d * DAY)).outcome).toBe(
        "repeat"
      );
    }
    expect(slackPosts).toHaveLength(1);
    // Each quiet day still leaves a row saying why.
    const rows = await listOutbox(env.DB, { source: "models" });
    expect(rows.filter((r) => r.outcome === "silent")).toHaveLength(6);
    expect(rows.find((r) => r.outcome === "silent")?.reason).toBe(
      "unchanged since 2026-12-07"
    );

    expect((await dailyModelCheck(withEnv(), NOW + 7 * DAY)).outcome).toBe(
      "posted"
    );
    expect(slackPosts).toHaveLength(2);
  });

  it("posts again after an all-clear, even with the same findings as before it", async () => {
    const DAY = 86_400_000;
    const allLive = {
      models: async () => [
        ...MODEL_LIST.models.map((m) => ({ name: m.id, properties: [] })),
        ...Array.from({ length: 20 }, (_, i) => ({
          name: `@cf/o/m${i}`,
          properties: []
        }))
      ]
    };
    await dailyModelCheck(withEnv(), NOW);
    await dailyModelCheck(withEnv({ AI: allLive }), NOW + DAY);
    expect((await dailyModelCheck(withEnv(), NOW + 2 * DAY)).outcome).toBe(
      "posted"
    );
    expect(slackPosts).toHaveLength(2);
  });

  it("reads listed files directly, so a lagging code search reports nothing stale", async () => {
    searchLags = true;
    const { findings } = await dailyModelCheck(withEnv(), NOW);
    expect(findings.stale).toEqual([]);
    expect(findings.failed).toEqual([]);
  });

  it("skips a file code search still returns after it was deleted", async () => {
    const { findings } = await dailyModelCheck(withEnv(), NOW);
    expect(findings.failed).toEqual([]);
    expect(findings.unlisted).toEqual([]);
  });

  it("stays silent, and records that it ran, when everything is live", async () => {
    const allLive = {
      models: async () => [
        ...MODEL_LIST.models.map((m) => ({ name: m.id, properties: [] })),
        ...Array.from({ length: 20 }, (_, i) => ({
          name: `@cf/o/m${i}`,
          properties: []
        }))
      ]
    };
    const result = await dailyModelCheck(withEnv({ AI: allLive }), NOW);
    expect(result.outcome).toBe("silent");
    expect(slackPosts).toEqual([]);
    const [row] = await listOutbox(env.DB, { source: "models" });
    expect(row.outcome).toBe("silent");
  });

  it("runs from the real scheduled entry, and reports a catalogue it cannot read", async () => {
    // Through the Worker's own scheduled handler. The test Worker has no AI
    // binding, so the catalogue read fails — which must be said, not
    // swallowed: a check that cannot run looks exactly like a clean one.
    await fire(DAILY_CRON);
    expect(slackPosts).toHaveLength(1);
    expect(slackPosts[0]).toContain("Could not read the Workers AI catalogue");
  });
});

describe("runtime net", () => {
  it("posts a Worker logging 5028, and not again within a day", async () => {
    const [result] = await runtimeModelCheck(withEnv(), NOW);
    expect(result.outcome).toBe("posted");
    expect(result.hit).toMatchObject({
      script: "translations",
      model: DOC_MODEL,
      count: 230
    });

    // The grouped count asks for the retirement text in messages or errors.
    expect(observabilityBodies[0].parameters.filterCombination).toBe("or");
    expect(
      observabilityBodies[0].parameters.filters.map((f: any) => f.value)
    ).toEqual(["was deprecated on", "was deprecated on"]);
    expect(
      observabilityBodies[0].timeframe.to -
        observabilityBodies[0].timeframe.from
    ).toBe(65 * 60_000);

    expect(slackPosts[0]).toContain(
      "Worker `translations` is calling a retired Workers AI model"
    );
    expect(slackPosts[0]).toContain("DOC_TRANSLATION_MODEL");

    const later = await runtimeModelCheck(withEnv(), NOW + 60 * 60_000);
    expect(later[0].outcome).toBe("repeat");
    expect(slackPosts).toHaveLength(1);

    const nextDay = await runtimeModelCheck(withEnv(), NOW + 25 * 60 * 60_000);
    expect(nextDay[0].outcome).toBe("posted");
    expect(slackPosts).toHaveLength(2);
  });

  it("runs from the real scheduled entry on the hourly cron", async () => {
    // No CF credentials in the test Worker: the net logs that it is off and
    // posts nothing, rather than failing the invocation.
    await fire(HOURLY_CRON);
    expect(slackPosts).toEqual([]);
  });
});
