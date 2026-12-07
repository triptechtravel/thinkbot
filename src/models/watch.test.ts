import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";
import { DEFAULT_MODEL } from "../config";
import type { CatalogueModel } from "./catalogue";
import {
  isProductionPath,
  quotedModelIds,
  staleEntries,
  unlisted
} from "./drift";
import { MODEL_LIST, validateModelList, type ModelList } from "./registry";
import { parseRetired } from "./runtime";
import {
  assessModels,
  formatDaily,
  formatRuntimeHit,
  hasFindings,
  modelState
} from "./watch";

const TODAY = "2026-12-07";

const catalogue = (
  entries: Array<[string, string | null]>
): Map<string, CatalogueModel> =>
  new Map(
    entries.map(([name, deprecationDate]) => [name, { name, deprecationDate }])
  );

const list: ModelList = {
  models: [
    {
      id: "@cf/deepseek-ai/deepseek-v4-flash-0731",
      repo: "acme/workers",
      file: "shared/src/document-translate.ts",
      name: "DOC_TRANSLATION_MODEL",
      powers: "long-form document translation"
    },
    {
      id: "@cf/openai/gpt-oss-120b",
      repo: "acme/workers",
      file: "shared/src/translation.ts",
      name: "UI_STRING_MODEL",
      powers: "app UI strings"
    },
    {
      id: "@cf/meta/m2m100-1.2b",
      repo: "acme/site",
      file: "lib/foreign.ts",
      name: "M2M_MODEL",
      powers: "UGC translation"
    }
  ],
  ignore: [
    {
      id: "@cf/old/bench",
      repo: "acme/site",
      file: "lib/aiConfig.ts",
      why: "benchmark"
    }
  ]
};

describe("modelState", () => {
  it("reads a model missing from the catalogue as retired", () => {
    expect(modelState(catalogue([]), "@cf/a/b", TODAY)).toEqual({
      kind: "retired",
      date: null
    });
  });

  it("reads a past or same-day deprecation date as retired", () => {
    const c = catalogue([
      ["@cf/a/past", "2026-11-20"],
      ["@cf/a/today", TODAY]
    ]);
    expect(modelState(c, "@cf/a/past", TODAY)).toEqual({
      kind: "retired",
      date: "2026-11-20"
    });
    expect(modelState(c, "@cf/a/today", TODAY).kind).toBe("retired");
  });

  it("counts the days to a future deprecation date", () => {
    const c = catalogue([["@cf/a/soon", "2026-12-22"]]);
    expect(modelState(c, "@cf/a/soon", TODAY)).toEqual({
      kind: "deprecating",
      date: "2026-12-22",
      days: 15
    });
  });

  it("reads a model with no date as live", () => {
    expect(
      modelState(catalogue([["@cf/a/b", null]]), "@cf/a/b", TODAY)
    ).toEqual({ kind: "live" });
  });
});

describe("assessModels", () => {
  // The state of the catalogue the day this was written: the doc model gone
  // (listed only with include_deprecated, dated 2026-11-20), the rest live.
  const live = catalogue([
    ["@cf/deepseek-ai/deepseek-v4-flash-0731", "2026-11-20"],
    ["@cf/openai/gpt-oss-120b", null],
    ["@cf/meta/m2m100-1.2b", "2027-01-15"]
  ]);

  it("names the retired model with every place it is set and what it powers", () => {
    const f = assessModels({
      list,
      catalogue: live,
      found: null,
      today: TODAY
    });
    expect(f.retired.map((r) => r.id)).toEqual([
      "@cf/deepseek-ai/deepseek-v4-flash-0731"
    ]);
    expect(f.deprecating.map((d) => d.id)).toEqual(["@cf/meta/m2m100-1.2b"]);

    const text = formatDaily(f);
    expect(text).toContain("1 retired, 1 deprecating");
    expect(text).toContain(
      "`@cf/deepseek-ai/deepseek-v4-flash-0731` retired 2026-11-20"
    );
    expect(text).toContain(
      "workers `shared/src/document-translate.ts` DOC_TRANSLATION_MODEL: long-form document translation"
    );
    expect(text).toContain(
      "`@cf/meta/m2m100-1.2b` deprecated on 2027-01-15 (in 39 days)"
    );
    expect(text).toContain("site `lib/foreign.ts` M2M_MODEL: UGC translation");
  });

  it("is quiet when everything listed is live and the code matches the list", () => {
    const allLive = catalogue(list.models.map((m) => [m.id, null]));
    const found = list.models.map(({ id, repo, file }) => ({ id, repo, file }));
    const f = assessModels({ list, catalogue: allLive, found, today: TODAY });
    expect(hasFindings(f)).toBe(false);
  });

  it("reports ids in code that the list does not cover, and entries the code left behind", () => {
    const allLive = catalogue([
      ...list.models.map((m): [string, null] => [m.id, null]),
      ["@cf/new/model", null]
    ]);
    const found = [
      // The doc model was swapped in code but not on the list.
      {
        id: "@cf/new/model",
        repo: "acme/workers",
        file: "shared/src/document-translate.ts"
      },
      {
        id: "@cf/openai/gpt-oss-120b",
        repo: "acme/workers",
        file: "shared/src/translation.ts"
      },
      { id: "@cf/meta/m2m100-1.2b", repo: "acme/site", file: "lib/foreign.ts" },
      // Ignored: named in production code but never run.
      { id: "@cf/old/bench", repo: "acme/site", file: "lib/aiConfig.ts" }
    ];
    const f = assessModels({ list, catalogue: allLive, found, today: TODAY });
    expect(f.unlisted).toEqual([
      {
        id: "@cf/new/model",
        repo: "acme/workers",
        file: "shared/src/document-translate.ts",
        state: { kind: "live" }
      }
    ]);
    expect(f.stale.map((s) => s.id)).toEqual([
      "@cf/deepseek-ai/deepseek-v4-flash-0731"
    ]);
    const text = formatDaily(f);
    expect(text).toContain("not on thinkbot's model list");
    expect(text).toContain(
      "`@cf/new/model` in workers `shared/src/document-translate.ts`"
    );
    expect(text).toContain("no longer in that file");
  });

  it("says so when the catalogue could not be read, rather than calling everything retired", () => {
    const f = assessModels({
      list,
      catalogue: null,
      found: null,
      today: TODAY,
      failed: ["Could not read the Workers AI catalogue: boom"]
    });
    expect(f.retired).toEqual([]);
    expect(formatDaily(f)).toContain(
      ":warning: Could not read the Workers AI catalogue: boom"
    );
  });
});

describe("drift scanning", () => {
  it("counts only quoted ids, not ones in backtick prose", () => {
    const source = [
      "/** Was `@cf/openai/gpt-oss-120b`. */",
      'export const DEFAULT_MODEL = "@cf/zai-org/glm-5.3";',
      "const M = '@cf/meta/m2m100-1.2b' as const",
      "// see @cf/meta/llama-2 for history"
    ].join("\n");
    expect(quotedModelIds(source)).toEqual([
      "@cf/zai-org/glm-5.3",
      "@cf/meta/m2m100-1.2b"
    ]);
  });

  it("skips tests, benchmarks, scripts, docs and generated types", () => {
    for (const path of [
      "moderation/test/bench/x.itest.ts",
      "translations/benchmark/worker.ts",
      "lib/utilities/aiRun.test.ts",
      "tests/bench/workersAi.ts",
      "scripts/triage-harness.mjs",
      "agent/worker-configuration.d.ts",
      "README.md",
      "docs/worker-notes.md"
    ]) {
      expect(isProductionPath(path), path).toBe(false);
    }
    expect(isProductionPath("shared/src/translation.ts")).toBe(true);
    expect(isProductionPath("lib/Page/AiFeatureContent.tsx")).toBe(true);
  });

  it("matches references per repo and file", () => {
    const found = [
      { id: "@cf/openai/gpt-oss-120b", repo: "acme/site", file: "x.ts" }
    ];
    expect(unlisted(list, found)).toEqual(found);
    expect(staleEntries(list, found)).toHaveLength(3);
  });
});

describe("the runtime net's parsing", () => {
  it("reads the model and date out of Cloudflare's 5028 message", () => {
    expect(
      parseRetired(
        "[ai-document-translate] hi chunk failed, keeping English: 5028: @cf/deepseek-ai/deepseek-v4-flash-0731 was deprecated on 2026-11-20. See the model catalog for alternatives: https://developers.cloudflare.com/workers-ai/models/"
      )
    ).toEqual({
      model: "@cf/deepseek-ai/deepseek-v4-flash-0731",
      deprecatedOn: "2026-11-20"
    });
    expect(parseRetired("timeout")).toBeNull();
  });

  it("names the Worker, the model, where it is set and the logged line", () => {
    const text = formatRuntimeHit(
      {
        script: "translations",
        model: "@cf/deepseek-ai/deepseek-v4-flash-0731",
        deprecatedOn: "2026-11-20",
        count: 230,
        example:
          "hi chunk failed, keeping English: 5028: … was deprecated on 2026-11-20."
      },
      list
    );
    expect(text).toContain(
      "Worker `translations` is calling a retired Workers AI model"
    );
    expect(text).toContain(
      "`@cf/deepseek-ai/deepseek-v4-flash-0731` (retired 2026-11-20)"
    );
    expect(text).toContain("about 230 times");
    expect(text).toContain(
      "DOC_TRANSLATION_MODEL: long-form document translation"
    );
    expect(text).toContain("> hi chunk failed, keeping English");
  });

  it("says when the failing model is not on the list", () => {
    const text = formatRuntimeHit(
      {
        script: "x",
        model: "@cf/a/b",
        deprecatedOn: null,
        count: 0,
        example: null
      },
      list
    );
    expect(text).toContain("Not on thinkbot's model list");
  });
});

describe("ai-models.json", () => {
  it("is well formed", () => {
    expect(() => validateModelList(MODEL_LIST)).not.toThrow();
    expect(() =>
      validateModelList({
        models: [{ id: "gpt-oss", repo: "x", file: "", name: "", powers: "" }]
      })
    ).toThrow(/models\[0\]\.id/);
  });

  it("watches thinkbot's own model", () => {
    const own = MODEL_LIST.models.filter(
      (m) => m.repo.endsWith("/thinkbot") && m.file === "src/config.ts"
    );
    expect(own.map((m) => m.id)).toEqual([DEFAULT_MODEL]);
  });

  it("covers every model id thinkbot's own source sets", () => {
    const root = join(import.meta.dirname, "..");
    const files: string[] = [];
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        const path = join(dir, name);
        if (statSync(path).isDirectory()) walk(path);
        else if (/\.ts$/.test(name)) files.push(path);
      }
    };
    walk(root);

    const listed = new Set(
      MODEL_LIST.models
        .filter((m) => m.repo.endsWith("/thinkbot"))
        .map((m) => `${m.file}|${m.id}`)
    );
    const missing = files
      .map((path) => `src/${relative(root, path)}`)
      .filter(isProductionPath)
      .filter((file) => !/\.test\.ts$/.test(file))
      .flatMap((file) =>
        quotedModelIds(readFileSync(join(root, "..", file), "utf8")).map(
          (id) => `${file}|${id}`
        )
      )
      .filter((ref) => !listed.has(ref));
    expect(missing).toEqual([]);
  });
});
