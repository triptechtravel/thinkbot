import { createVerify, generateKeyPairSync } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { githubMissing, githubToken } from "./github-auth";

// PKCS#1, the format GitHub hands out.
const { privateKey, publicKey } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  privateKeyEncoding: { type: "pkcs1", format: "pem" },
  publicKeyEncoding: { type: "spki", format: "pem" }
});

/** A new App per test: the token is cached per App and owner. */
const app = (over: Record<string, string | undefined> = {}) =>
  ({
    GITHUB_APP_ID: crypto.randomUUID(),
    GITHUB_APP_PRIVATE_KEY: privateKey,
    GITHUB_OWNER: "acme",
    ...over
  }) as unknown as Env;

let calls: { path: string; auth: string }[];
let answers: Record<string, () => Response>;

beforeEach(() => {
  calls = [];
  answers = {
    "/orgs/acme/installation": () => Response.json({ id: 7 }),
    "/app/installations/7/access_tokens": () =>
      Response.json({
        token: `ghs_${calls.length}`,
        expires_at: new Date(Date.now() + 3_600_000).toISOString()
      })
  };
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    const path = new URL(url).pathname;
    calls.push({ path, auth: new Headers(init.headers).get("authorization")! });
    return answers[path]?.() ?? new Response("Not Found", { status: 404 });
  });
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("githubToken", () => {
  it("signs in as the App with a key GitHub can verify", async () => {
    const env = app();
    expect(await githubToken(env)).toBe("ghs_2");
    const [header, claims, signature] = calls[0].auth.slice(7).split(".");
    expect(
      createVerify("RSA-SHA256")
        .update(`${header}.${claims}`)
        .verify(publicKey, signature, "base64url")
    ).toBe(true);
    const { iss, iat, exp } = JSON.parse(
      Buffer.from(claims, "base64url").toString()
    );
    expect(iss).toBe(env.GITHUB_APP_ID);
    expect(exp - iat).toBeLessThanOrEqual(600);
  });

  it("reuses the token, then replaces it before it expires", async () => {
    vi.useFakeTimers();
    const env = app();
    const first = await githubToken(env);
    vi.advanceTimersByTime(45 * 60_000);
    expect(await githubToken(env)).toBe(first);
    vi.advanceTimersByTime(6 * 60_000);
    expect(await githubToken(env)).not.toBe(first);
  });

  it("finds the installation when the owner is a person", async () => {
    delete answers["/orgs/acme/installation"];
    answers["/users/acme/installation"] = () => Response.json({ id: 7 });
    expect(await githubToken(app())).toBe("ghs_3");
  });

  it("says so when the App is not installed", async () => {
    delete answers["/orgs/acme/installation"];
    await expect(githubToken(app())).rejects.toThrow(
      "GitHub App sign-in returned 404"
    );
  });

  it("uses GITHUB_TOKEN when there is no App", async () => {
    const env = { GITHUB_TOKEN: "pat", GITHUB_OWNER: "acme" } as Env;
    expect(await githubToken(env)).toBe("pat");
    expect(calls).toEqual([]);
  });
});

describe("githubMissing", () => {
  it.each([
    ["an App", app(), []],
    ["a token", { GITHUB_TOKEN: "t", GITHUB_OWNER: "o" }, []],
    [
      "an App without its key, even beside a token",
      app({ GITHUB_APP_PRIVATE_KEY: " ", GITHUB_TOKEN: "t" }),
      ["GITHUB_APP_PRIVATE_KEY"]
    ],
    [
      "nothing",
      {},
      [
        "GITHUB_APP_ID and GITHUB_APP_PRIVATE_KEY, or GITHUB_TOKEN",
        "GITHUB_OWNER"
      ]
    ]
  ])("with %s", (_name, env, expected) => {
    expect(githubMissing(env as Env)).toEqual(expected);
  });
});
