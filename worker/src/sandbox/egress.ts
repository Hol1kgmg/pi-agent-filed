import { WorkerEntrypoint } from "cloudflare:workers";

const GITHUB_HOSTS = new Set(["api.github.com", "github.com", "codeload.github.com"]);
const REFRESH_BEFORE_MS = 5 * 60_000;

/** The goal's work repository, fixed by the PO's `set_repository`. */
export type Repository = { repository: string; installationId: number };

const cached = new Map<string, { token: string; expiresAt: number }>();

const base64url = (bytes: Uint8Array | string): string =>
  btoa(typeof bytes === "string" ? bytes : String.fromCharCode(...bytes))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");

/** WebCrypto reads only PKCS#8, so the App's PKCS#1 key is converted once with `openssl pkcs8 -topk8 -nocrypt`. */
async function appJwt(appId: string, pem: string): Promise<string> {
  const der = Uint8Array.from(atob(pem.replace(/-----[^-]+-----|\s/g, "")), (c) => c.charCodeAt(0));
  const key = await crypto.subtle.importKey("pkcs8", der, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["sign"]);
  const now = Math.floor(Date.now() / 1000);
  // Backdated a minute: GitHub rejects an `iat` ahead of its own clock.
  const body = `${base64url(JSON.stringify({ alg: "RS256", typ: "JWT" }))}.${base64url(JSON.stringify({ iat: now - 60, exp: now + 540, iss: appId }))}`;
  const signature = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, new TextEncoder().encode(body));
  return `${body}.${base64url(new Uint8Array(signature))}`;
}

const appHeaders = async (env: Env) => ({
  authorization: `Bearer ${await appJwt(env.GITHUB_APP_ID, env.GITHUB_APP_PRIVATE_KEY)}`,
  accept: "application/vnd.github+json",
  "user-agent": "pi-agent-filed",
});

/** The App's installation on `repository` ("owner/repo"); throws when the App is not installed there. */
export async function findInstallation(env: Env, repository: string): Promise<Repository> {
  if (!env.GITHUB_APP_ID) throw new Error("The GitHub App is not configured");
  const response = await fetch(`https://api.github.com/repos/${repository}/installation`, { headers: await appHeaders(env) });
  if (response.status === 404) throw new Error(`The GitHub App is not installed on ${repository}`);
  if (!response.ok) throw new Error(`github_installation_${response.status}`);
  const { id } = (await response.json()) as { id: number };
  return { repository, installationId: id };
}

/** An installation token for the goal's repository only, and only for contents and pull requests. */
async function installationToken(env: Env, { repository, installationId }: Repository): Promise<string> {
  const key = `${installationId}/${repository}`;
  const hit = cached.get(key);
  if (hit && hit.expiresAt - REFRESH_BEFORE_MS > Date.now()) return hit.token;
  const response = await fetch(`https://api.github.com/app/installations/${installationId}/access_tokens`, {
    method: "POST",
    headers: await appHeaders(env),
    body: JSON.stringify({
      repositories: [repository.split("/")[1]],
      permissions: { contents: "write", pull_requests: "write" },
    }),
  });
  if (!response.ok) throw new Error(`github_token_${response.status}`);
  const { token, expires_at } = (await response.json()) as { token: string; expires_at: string };
  cached.set(key, { token, expiresAt: Date.parse(expires_at) });
  return token;
}

/** Outbound handler of every sandbox container: the only place a GitHub credential is used. */
export class Egress extends WorkerEntrypoint<Env, Repository | undefined> {
  async fetch(request: Request): Promise<Response> {
    const host = new URL(request.url).hostname;
    const repository = this.ctx.props;
    if (!GITHUB_HOSTS.has(host) || !repository) return fetch(request);
    let token: string;
    try {
      token = await installationToken(this.env, repository);
    } catch (error) {
      // The container learns only that the token was refused, not the App's setup.
      console.error("github_token_failed", String(error));
      return new Response("github_token_failed", { status: 502 });
    }
    const headers = new Headers(request.headers);
    headers.set(
      "authorization",
      host === "api.github.com" ? `Bearer ${token}` : `Basic ${btoa(`x-access-token:${token}`)}`,
    );
    return fetch(new Request(request, { headers }));
  }
}
