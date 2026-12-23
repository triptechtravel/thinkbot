import { describe, expect, it, vi } from "vitest";
import { runOpsTurn } from "./agent-ops";
import { DEFAULT_MODEL, FALLBACK_MODEL } from "./config";

/**
 * The real AI SDK and Workers AI provider; only the AI binding is stood in,
 * throwing the errors Workers AI throws.
 */
const RATE_LIMITED =
  "3021: rate limiting: inference request per min rate reached";

function envWith(run: (model: string) => unknown): {
  env: Env;
  asked: string[];
} {
  const asked: string[] = [];
  const AI = {
    run: async (model: string) => {
      asked.push(model);
      return run(model);
    }
  };
  return { env: { AI } as unknown as Env, asked };
}

const refuse = (message: string) => {
  throw Object.assign(new Error(message), { name: "AiError" });
};

describe("runOpsTurn — when the model refuses a call", () => {
  it.each([
    ["rate limited", RATE_LIMITED],
    ["retired", `5028: ${DEFAULT_MODEL} was deprecated on 2026-12-28`]
  ])(
    "answers from the fallback when %s, and says which model wrote it",
    async (_, error) => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const { env, asked } = envWith((model) =>
        model === DEFAULT_MODEL ? refuse(error) : { response: "A finding." }
      );

      const result = await runOpsTurn(env, "why?");

      expect(result.text).toBe("A finding.");
      expect(result.error).toBeUndefined();
      expect(result.model).toBe(FALLBACK_MODEL);
      expect(asked).toEqual([DEFAULT_MODEL, FALLBACK_MODEL]);
      // Logged with the original error: the hourly retirement check reads it.
      expect(warn.mock.calls.flat().join(" ")).toContain(error);
      warn.mockRestore();
    }
  );

  it("leaves the fallback alone when the model answers", async () => {
    const { env, asked } = envWith(() => ({ response: "A finding." }));

    expect((await runOpsTurn(env, "why?")).model).toBe(DEFAULT_MODEL);
    expect(asked).toEqual([DEFAULT_MODEL]);
  });

  it("reports an error, never a finding, when both refuse", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { env } = envWith(() => refuse("5007: No such model"));

    const result = await runOpsTurn(env, "why?");

    expect(result.error).toContain("5007");
    vi.restoreAllMocks();
  });
});
