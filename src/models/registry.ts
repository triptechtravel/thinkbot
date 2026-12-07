/**
 * The Workers AI models this deployment's production code runs.
 *
 * The list is `ai-models.json` at the repository root, kept by hand: one entry
 * per place a model id is set, naming the repo, the file and what it powers.
 * It is data about the estate, like `database_id` in wrangler.jsonc, so a fork
 * replaces the file rather than patching code.
 *
 * Why a hand-kept list and not a scan of the repos: a scan can say a string
 * appears in a file, but not what breaks when the model behind it goes, and
 * "what breaks" is the line someone needs at 9am. The scan still runs
 * (`drift.ts`), but only to say when the list has fallen behind the code.
 *
 * Why this exists at all: on 2026-11-20 Cloudflare retired
 * `@cf/deepseek-ai/deepseek-v4-flash-0731` and `@cf/moonshotai/kimi-k2.6`.
 * The translations Worker kept English for 17 days and thinkbot itself failed
 * every investigation, and nothing told anyone.
 */

import list from "../../ai-models.json";

export interface ModelEntry {
  /** Workers AI model id, e.g. `@cf/openai/gpt-oss-120b`. */
  id: string;
  /** `owner/repo` on GitHub. */
  repo: string;
  /** Path of the file that sets the id, from the repo root. */
  file: string;
  /** The constant holding it, or `(literal)`. */
  name: string;
  /** What stops working when the model does. */
  powers: string;
}

/** A production file that names a model it never runs. */
export interface IgnoredReference {
  id: string;
  repo: string;
  file: string;
  why: string;
}

export interface ModelList {
  models: ModelEntry[];
  ignore: IgnoredReference[];
}

const MODEL_ID = /^@(cf|hf)\/[\w.-]+\/[\w.-]+$/;
const REPO = /^[\w.-]+\/[\w.-]+$/;

/**
 * Throws on a malformed list. A typo here would otherwise be a model nobody
 * watches, which is the failure this module exists to prevent.
 */
export function validateModelList(value: unknown): ModelList {
  const raw = value as Partial<ModelList> | null;
  if (!raw || !Array.isArray(raw.models)) {
    throw new Error("ai-models.json: `models` must be an array");
  }
  const problems: string[] = [];
  raw.models.forEach((m, i) => {
    if (!m || typeof m !== "object") return problems.push(`models[${i}]`);
    if (!MODEL_ID.test(m.id)) problems.push(`models[${i}].id "${m.id}"`);
    if (!REPO.test(m.repo)) problems.push(`models[${i}].repo "${m.repo}"`);
    if (!m.file) problems.push(`models[${i}].file`);
    if (!m.name) problems.push(`models[${i}].name`);
    if (!m.powers) problems.push(`models[${i}].powers`);
  });
  (raw.ignore ?? []).forEach((m, i) => {
    if (!MODEL_ID.test(m?.id)) problems.push(`ignore[${i}].id`);
    if (!REPO.test(m?.repo)) problems.push(`ignore[${i}].repo`);
    if (!m?.file || !m?.why) problems.push(`ignore[${i}] needs file and why`);
  });
  if (problems.length > 0) {
    throw new Error(`ai-models.json is malformed: ${problems.join(", ")}`);
  }
  return { models: raw.models, ignore: raw.ignore ?? [] };
}

export const MODEL_LIST: ModelList = validateModelList(list);

/** Every repo the list names, so the drift scan knows where to look. */
export function listedRepos(list: ModelList): string[] {
  return [...new Set(list.models.map((m) => m.repo))].sort();
}

/** Short repo name for messages: `cloudflare-worker-functions`. */
export function repoName(repo: string): string {
  return repo.split("/").pop() ?? repo;
}
