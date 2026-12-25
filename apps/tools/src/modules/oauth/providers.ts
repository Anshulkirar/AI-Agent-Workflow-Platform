// Everything that differs between OAuth providers lives here; the flow itself is in oauth.service.ts.
import type { OAuthPermission } from "@agentflow/types";

export type ProviderId = "google" | "github" | "slack" | "notion";

export type Credentials = { clientId: string; clientSecret: string };

export type TokenSet = {
  accessToken: string;
  refreshToken?: string;
  /** Seconds; absent when the token does not expire. */
  expiresIn?: number;
  /** Scopes the provider says it granted; absent when it doesn't say. */
  scopes?: string[];
  account?: { id: string; name: string };
};

/** The provider refused. `revoked` means only signing in again can help. */
export class ProviderError extends Error {
  constructor(
    message: string,
    readonly revoked = false,
  ) {
    super(message);
    this.name = "ProviderError";
  }
}

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any -- provider payloads

type Provider = {
  authorizeUrl: string;
  authorizeParams: (scopes: string[]) => Record<string, string>;
  pkce: boolean;
  token: (credentials: Credentials, params: Record<string, string>) => Promise<TokenSet>;
  /** Who the token belongs to; also the connection test. */
  account: (accessToken: string) => Promise<{ id: string; name: string }>;
  revoke: (credentials: Credentials, tokens: { accessToken: string; refreshToken?: string }) => Promise<unknown>;
};

const REVOKED = new Set(["invalid_grant", "invalid_auth", "token_revoked", "account_inactive", "bad_refresh_token"]);

async function call(url: string, init: RequestInit = {}): Promise<Json> {
  let response: Response;
  try {
    response = await fetch(url, {
      ...init,
      headers: { accept: "application/json", "user-agent": "AgentFlow", ...init.headers },
      redirect: "error",
      signal: AbortSignal.timeout(10_000),
    });
  } catch {
    throw new ProviderError("The provider could not be reached.");
  }
  const body = ((await response.json().catch(() => null)) ?? {}) as Json;
  // GitHub and Slack report failures with status 200. Only the short code is kept: never the payload.
  if (!response.ok || body.ok === false || typeof body.error === "string") {
    const code = typeof body.error === "string" ? body.error.slice(0, 80) : `status ${response.status}`;
    throw new ProviderError(`The provider refused the request (${code}).`, response.status === 401 || REVOKED.has(code));
  }
  return body;
}

const form = (params: Record<string, string>): RequestInit => ({ method: "POST", body: new URLSearchParams(params) });
const bearer = (token: string, headers: Record<string, string> = {}): RequestInit => ({
  headers: { authorization: `Bearer ${token}`, ...headers },
});
const basic = ({ clientId, clientSecret }: Credentials) => `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString("base64")}`;
const split = (scope: unknown) => (typeof scope === "string" ? scope.split(/[ ,]+/).filter(Boolean) : undefined);

function tokenSet(body: Json, account?: TokenSet["account"]): TokenSet {
  if (typeof body.access_token !== "string") throw new ProviderError("The provider did not return a token.");
  return {
    accessToken: body.access_token,
    refreshToken: typeof body.refresh_token === "string" ? body.refresh_token : undefined,
    expiresIn: typeof body.expires_in === "number" ? body.expires_in : undefined,
    scopes: split(body.scope),
    account,
  };
}

const withClient = ({ clientId, clientSecret }: Credentials, params: Record<string, string>) => ({
  client_id: clientId,
  client_secret: clientSecret,
  ...params,
});

export const providers: Record<ProviderId, Provider> = {
  google: {
    authorizeUrl: "https://accounts.google.com/o/oauth2/v2/auth",
    // offline + consent: without them Google returns no refresh token on a repeat sign-in.
    authorizeParams: (scopes) => ({ scope: ["openid", "email", ...scopes].join(" "), access_type: "offline", prompt: "consent" }),
    pkce: true,
    token: async (credentials, params) => tokenSet(await call("https://oauth2.googleapis.com/token", form(withClient(credentials, params)))),
    account: async (token) => {
      const user = await call("https://openidconnect.googleapis.com/v1/userinfo", bearer(token));
      return { id: String(user.sub), name: String(user.email) };
    },
    revoke: (_credentials, tokens) =>
      fetch("https://oauth2.googleapis.com/revoke", { ...form({ token: tokens.refreshToken ?? tokens.accessToken }), signal: AbortSignal.timeout(10_000) }),
  },
  github: {
    authorizeUrl: "https://github.com/login/oauth/authorize",
    authorizeParams: (scopes) => ({ scope: ["read:user", ...scopes].join(" ") }),
    pkce: true,
    token: async (credentials, params) =>
      tokenSet(await call("https://github.com/login/oauth/access_token", form(withClient(credentials, params)))),
    account: async (token) => {
      const user = await call("https://api.github.com/user", bearer(token));
      return { id: String(user.id), name: String(user.login) };
    },
    revoke: (credentials, tokens) =>
      fetch(`https://api.github.com/applications/${encodeURIComponent(credentials.clientId)}/token`, {
        method: "DELETE",
        headers: { authorization: basic(credentials), "content-type": "application/json", "user-agent": "AgentFlow" },
        body: JSON.stringify({ access_token: tokens.accessToken }),
        signal: AbortSignal.timeout(10_000),
      }),
  },
  slack: {
    authorizeUrl: "https://slack.com/oauth/v2/authorize",
    authorizeParams: (scopes) => ({ scope: scopes.join(",") }),
    pkce: false,
    token: async (credentials, params) => {
      const body = await call("https://slack.com/api/oauth.v2.access", form(withClient(credentials, params)));
      return tokenSet(body, body.team && { id: String(body.team.id), name: String(body.team.name) });
    },
    account: async (token) => {
      const info = await call("https://slack.com/api/auth.test", { method: "POST", ...bearer(token) });
      return { id: String(info.team_id), name: String(info.team) };
    },
    revoke: (_credentials, tokens) => call("https://slack.com/api/auth.revoke", { method: "POST", ...bearer(tokens.accessToken) }),
  },
  notion: {
    authorizeUrl: "https://api.notion.com/v1/oauth/authorize",
    // Notion's permissions are set on the integration itself, and the user picks pages to share.
    authorizeParams: () => ({ owner: "user" }),
    pkce: false,
    token: async (credentials, params) => {
      const body = await call("https://api.notion.com/v1/oauth/token", {
        method: "POST",
        headers: { authorization: basic(credentials), "content-type": "application/json" },
        body: JSON.stringify(params),
      });
      return tokenSet(body, { id: String(body.workspace_id), name: String(body.workspace_name ?? "Notion workspace") });
    },
    account: async (token) => {
      const me = await call("https://api.notion.com/v1/users/me", bearer(token, { "notion-version": "2022-06-28" }));
      return { id: String(me.id), name: String(me.bot?.workspace_name ?? me.name ?? "Notion workspace") };
    },
    revoke: (credentials, tokens) =>
      call("https://api.notion.com/v1/oauth/revoke", {
        method: "POST",
        headers: { authorization: basic(credentials), "content-type": "application/json" },
        body: JSON.stringify({ token: tokens.accessToken }),
      }),
  },
};

type Permission = OAuthPermission & { scopes: string[] };
export type Integration = { provider: ProviderId; permissions: Permission[] };

const permission = (key: string, label: string, description: string, scopes: string[], required = false): Permission => ({
  key,
  label,
  description,
  scopes,
  required,
});

const google = (scope: string) => `https://www.googleapis.com/auth/${scope}`;

/** What can be connected. Ids match the web catalogue. */
export const integrations: Record<string, Integration> = {
  gmail: {
    provider: "google",
    permissions: [
      permission("read", "Read email", "Fetch messages and threads.", [google("gmail.readonly")], true),
      permission("compose", "Compose drafts", "Create draft replies.", [google("gmail.compose")]),
      permission("send", "Send email", "Send without human review.", [google("gmail.send")]),
    ],
  },
  "google-drive": {
    provider: "google",
    permissions: [permission("read", "Read files", "Read the files in your Drive.", [google("drive.readonly")], true)],
  },
  "google-calendar": {
    provider: "google",
    permissions: [
      permission("freebusy", "Read free/busy", "Find open time slots.", [google("calendar.freebusy")], true),
      permission("events", "Manage events", "Book meetings and send invites.", [google("calendar.events")]),
    ],
  },
  github: {
    provider: "github",
    // GitHub OAuth apps have no read-only scope for private code, so say what is really granted.
    permissions: [permission("repo", "Repository access", "Read and write code, issues and pull requests.", ["repo"], true)],
  },
  slack: {
    provider: "slack",
    permissions: [
      permission("chat_write", "Post messages", "Send messages as the AgentFlow bot.", ["chat:write"], true),
      permission("channels_read", "Read public channels", "Answer questions using channel history.", ["channels:read", "channels:history"]),
      permission("users_read", "Read user profiles", "Mention people by name.", ["users:read"]),
    ],
  },
  notion: { provider: "notion", permissions: [] },
};
