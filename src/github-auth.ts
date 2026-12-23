/**
 * How thinkbot signs in to GitHub: a GitHub App, or a personal access token.
 *
 * Prefer the App. It belongs to the organisation, so it outlives whoever set
 * it up, and each token it issues lasts an hour. GITHUB_TOKEN still works for
 * a deployment that would rather not register one.
 */

import { createSign } from "node:crypto";

const API = "https://api.github.com";
/** Replace a token this long before it expires, so none dies mid-turn. */
const MARGIN_MS = 10 * 60_000;

type GitHubEnv = Pick<
  Env,
  "GITHUB_APP_ID" | "GITHUB_APP_PRIVATE_KEY" | "GITHUB_TOKEN" | "GITHUB_OWNER"
>;

const set = (value: string | undefined) => Boolean(value?.trim());

/** Env vars still needed before GitHub can be called. Empty means ready. */
export function githubMissing(env: GitHubEnv): string[] {
  const missing: string[] = [];
  // Half an App is a mistake worth naming, not a reason to use the token.
  if (set(env.GITHUB_APP_ID) || set(env.GITHUB_APP_PRIVATE_KEY)) {
    if (!set(env.GITHUB_APP_ID)) missing.push("GITHUB_APP_ID");
    if (!set(env.GITHUB_APP_PRIVATE_KEY))
      missing.push("GITHUB_APP_PRIVATE_KEY");
  } else if (!set(env.GITHUB_TOKEN)) {
    missing.push("GITHUB_APP_ID and GITHUB_APP_PRIVATE_KEY, or GITHUB_TOKEN");
  }
  if (!set(env.GITHUB_OWNER)) missing.push("GITHUB_OWNER");
  return missing;
}

const base64url = (text: string) => Buffer.from(text).toString("base64url");

function appJwt(id: string, privateKey: string): string {
  const seconds = Math.floor(Date.now() / 1000);
  const unsigned = [
    base64url(JSON.stringify({ alg: "RS256", typ: "JWT" })),
    // A minute early for clock drift; GitHub refuses more than 10 minutes.
    base64url(
      JSON.stringify({ iat: seconds - 60, exp: seconds + 540, iss: id })
    )
  ].join(".");
  // node:crypto, because GitHub hands out PKCS#1 keys and WebCrypto can't
  // import those.
  return `${unsigned}.${createSign("RSA-SHA256").update(unsigned).sign(privateKey, "base64url")}`;
}

async function asApp(
  jwt: string,
  method: string,
  path: string
): Promise<Response> {
  return fetch(`${API}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${jwt}`,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "thinkbot"
    },
    signal: AbortSignal.timeout(10_000)
  });
}

async function answer<T>(response: Response): Promise<T> {
  if (!response.ok) {
    throw new Error(
      `GitHub App sign-in returned ${response.status}: ${(await response.text()).slice(0, 200)}`
    );
  }
  return (await response.json()) as T;
}

// The resolved value only: a promise can't be shared between Worker requests.
let held: { key: string; token: string; expiresAt: number } | undefined;

/**
 * A token for GitHub's API. Call only when `githubMissing` is empty.
 *
 * The token carries everything the App was granted, so grant it read access
 * and nothing more.
 */
export async function githubToken(env: GitHubEnv): Promise<string> {
  if (!set(env.GITHUB_APP_ID)) return env.GITHUB_TOKEN!;

  const key = `${env.GITHUB_APP_ID}|${env.GITHUB_OWNER}`;
  if (held?.key === key && held.expiresAt - MARGIN_MS > Date.now()) {
    return held.token;
  }
  const jwt = appJwt(env.GITHUB_APP_ID!, env.GITHUB_APP_PRIVATE_KEY!);
  // GITHUB_OWNER may be an organisation or a person.
  let found = await asApp(jwt, "GET", `/orgs/${env.GITHUB_OWNER}/installation`);
  if (found.status === 404) {
    found = await asApp(jwt, "GET", `/users/${env.GITHUB_OWNER}/installation`);
  }
  const { id } = await answer<{ id: number }>(found);
  const issued = await answer<{ token: string; expires_at: string }>(
    await asApp(jwt, "POST", `/app/installations/${id}/access_tokens`)
  );
  held = {
    key,
    token: issued.token,
    expiresAt: Date.parse(issued.expires_at)
  };
  return issued.token;
}
