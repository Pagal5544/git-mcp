import OAuthProvider from "@cloudflare/workers-oauth-provider";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { McpAgent } from "agents/mcp";
import { z } from "zod";
import type { Env } from "./types";
import { GitHubHandler } from "./github-handler";
import { refreshGitHubAccessToken, type Props } from "./utils";

type StoredTokenRecord = {
  iv: string;
  ciphertext: string;
  refresh_iv?: string;
  refresh_ciphertext?: string;
  expires_at?: number | null;
  login: string;
  name: string | null;
  linked_at: string;
};

export class GitMcp extends McpAgent<Env, Record<string, never>, Props> {
  server = new McpServer({ name: "git-mcp", version: "2.2.0" });

  async init() {
    const props = this.props;
    if (!props?.login || !props?.accessToken) {
      throw new Error("GitHub OAuth session is missing its access token. Reconnect this MCP server through GitHub OAuth.");
    }

    const headers = {
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "git-mcp",
    };

    const deriveEncryptionKey = async () => {
      const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(this.env.COOKIE_ENCRYPTION_KEY));
      return crypto.subtle.importKey("raw", digest, { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
    };
    const encryptToken = async (token: string) => {
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const key = await deriveEncryptionKey();
      const encrypted = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, new TextEncoder().encode(token));
      const toBase64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes));
      return { iv: toBase64(iv), ciphertext: toBase64(new Uint8Array(encrypted)) };
    };
    const decryptToken = async (record: { iv: string; ciphertext: string }) => {
      const fromBase64 = (value: string) => Uint8Array.from(atob(value), c => c.charCodeAt(0));
      const key = await deriveEncryptionKey();
      const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: fromBase64(record.iv) }, key, fromBase64(record.ciphertext));
      return new TextDecoder().decode(plain);
    };

    const primarySessionKey = (login: string) => `primary-session:${login.toLowerCase()}`;
    const linkedKey = (login: string) => `linked-account:${props.login.toLowerCase()}:${login.toLowerCase()}`;

    const envPatFor = (login: string): string | null => {
      const normalized = login.trim().toUpperCase().replace(/[^A-Z0-9]/g, "_");
      const envMap = this.env as unknown as Record<string, unknown>;
      const specific = envMap[`GITHUB_PAT_${normalized}`];
      if (typeof specific === "string" && specific.trim()) return specific.trim();
      if (login.toLowerCase() === (this.env.GITHUB_OWNER || "").toLowerCase() && typeof this.env.GITHUB_TOKEN === "string" && this.env.GITHUB_TOKEN.trim()) {
        return this.env.GITHUB_TOKEN.trim();
      }
      return null;
    };

    let currentPrimaryAccessToken = props.accessToken;
    let currentPrimaryRefreshToken = props.refreshToken || null;
    let currentPrimaryExpiresAt = props.expiresAt || null;

    // Seed or hydrate primary session tokens from KV so rotated refresh tokens survive across Durable Object wakes.
    const loadPrimarySession = async () => {
      const raw = await this.env.OAUTH_KV.get(primarySessionKey(props.login));
      if (!raw) {
        if (currentPrimaryRefreshToken) {
          const encAccess = await encryptToken(currentPrimaryAccessToken);
          const encRefresh = await encryptToken(currentPrimaryRefreshToken);
          await this.env.OAUTH_KV.put(primarySessionKey(props.login), JSON.stringify({
            ...encAccess,
            refresh_iv: encRefresh.iv,
            refresh_ciphertext: encRefresh.ciphertext,
            expires_at: currentPrimaryExpiresAt,
            login: props.login,
            name: props.name || null,
            linked_at: new Date().toISOString(),
          } satisfies StoredTokenRecord));
        }
        return;
      }
      try {
        const parsed = JSON.parse(raw) as StoredTokenRecord;
        // If props has a newer OAuth grant (different accessToken than stored when fresh), prefer props and update KV.
        const storedAccess = await decryptToken({ iv: parsed.iv, ciphertext: parsed.ciphertext });
        const storedRefresh = parsed.refresh_iv && parsed.refresh_ciphertext
          ? await decryptToken({ iv: parsed.refresh_iv, ciphertext: parsed.refresh_ciphertext })
          : null;
        if (currentPrimaryRefreshToken && currentPrimaryRefreshToken !== storedRefresh && (!parsed.expires_at || (currentPrimaryExpiresAt && currentPrimaryExpiresAt > parsed.expires_at))) {
          const encAccess = await encryptToken(currentPrimaryAccessToken);
          const encRefresh = await encryptToken(currentPrimaryRefreshToken);
          await this.env.OAUTH_KV.put(primarySessionKey(props.login), JSON.stringify({
            ...encAccess,
            refresh_iv: encRefresh.iv,
            refresh_ciphertext: encRefresh.ciphertext,
            expires_at: currentPrimaryExpiresAt,
            login: props.login,
            name: props.name || null,
            linked_at: new Date().toISOString(),
          } satisfies StoredTokenRecord));
        } else {
          currentPrimaryAccessToken = storedAccess;
          if (storedRefresh) currentPrimaryRefreshToken = storedRefresh;
          if (parsed.expires_at !== undefined) currentPrimaryExpiresAt = parsed.expires_at;
        }
      } catch {
        // Keep props tokens if KV entry is unreadable.
      }
    };

    const inFlightRefresh = new Map<string, Promise<string | null>>();
    const dedupeRefresh = (key: string, fn: () => Promise<string | null>) => {
      const existing = inFlightRefresh.get(key);
      if (existing) return existing;
      const promise = fn().finally(() => {
        if (inFlightRefresh.get(key) === promise) inFlightRefresh.delete(key);
      });
      inFlightRefresh.set(key, promise);
      return promise;
    };

    const refreshPrimaryToken = (): Promise<string | null> => dedupeRefresh(`primary:${props.login.toLowerCase()}`, async () => {
      await loadPrimarySession();
      if (!currentPrimaryRefreshToken || !this.env.GITHUB_OAUTH_CLIENT_ID || !this.env.GITHUB_OAUTH_CLIENT_SECRET) {
        return envPatFor(props.login);
      }
      const refreshed = await refreshGitHubAccessToken({
        client_id: this.env.GITHUB_OAUTH_CLIENT_ID,
        client_secret: this.env.GITHUB_OAUTH_CLIENT_SECRET,
        refresh_token: currentPrimaryRefreshToken,
      });
      if (!refreshed) return envPatFor(props.login);
      currentPrimaryAccessToken = refreshed.accessToken;
      currentPrimaryRefreshToken = refreshed.refreshToken || currentPrimaryRefreshToken;
      currentPrimaryExpiresAt = refreshed.expiresAt || null;
      const encAccess = await encryptToken(currentPrimaryAccessToken);
      const encRefresh = currentPrimaryRefreshToken ? await encryptToken(currentPrimaryRefreshToken) : null;
      await this.env.OAUTH_KV.put(primarySessionKey(props.login), JSON.stringify({
        ...encAccess,
        ...(encRefresh ? { refresh_iv: encRefresh.iv, refresh_ciphertext: encRefresh.ciphertext } : {}),
        expires_at: currentPrimaryExpiresAt,
        login: props.login,
        name: props.name || null,
        linked_at: new Date().toISOString(),
      } satisfies StoredTokenRecord));
      return currentPrimaryAccessToken;
    });

    const refreshSecondaryToken = (login: string): Promise<string | null> => dedupeRefresh(`secondary:${login.toLowerCase()}`, async () => {
      const key = linkedKey(login);
      const stored = await this.env.OAUTH_KV.get(key);
      if (!stored) return envPatFor(login);
      try {
        const record = JSON.parse(stored) as StoredTokenRecord;
        if (!record.refresh_iv || !record.refresh_ciphertext || !this.env.GITHUB_OAUTH_CLIENT_ID || !this.env.GITHUB_OAUTH_CLIENT_SECRET) {
          return envPatFor(login);
        }
        const refreshTok = await decryptToken({ iv: record.refresh_iv, ciphertext: record.refresh_ciphertext });
        const refreshed = await refreshGitHubAccessToken({
          client_id: this.env.GITHUB_OAUTH_CLIENT_ID,
          client_secret: this.env.GITHUB_OAUTH_CLIENT_SECRET,
          refresh_token: refreshTok,
        });
        if (!refreshed) return envPatFor(login);
        const encAccess = await encryptToken(refreshed.accessToken);
        const encRefresh = refreshed.refreshToken ? await encryptToken(refreshed.refreshToken) : null;
        await this.env.OAUTH_KV.put(key, JSON.stringify({
          ...encAccess,
          ...(encRefresh ? { refresh_iv: encRefresh.iv, refresh_ciphertext: encRefresh.ciphertext } : {}),
          expires_at: refreshed.expiresAt || null,
          login: record.login,
          name: record.name,
          linked_at: record.linked_at,
        } satisfies StoredTokenRecord));
        return refreshed.accessToken;
      } catch {
        return envPatFor(login);
      }
    });

    const getLinkedToken = async (login: string, forceRefresh = false): Promise<string> => {
      const isPrimary = login.toLowerCase() === props.login.toLowerCase();
      if (isPrimary) {
        await loadPrimarySession();
        if (forceRefresh || (currentPrimaryExpiresAt && Date.now() >= currentPrimaryExpiresAt - 60_000)) {
          const refreshed = await refreshPrimaryToken();
          if (refreshed) return refreshed;
        }
        return currentPrimaryAccessToken;
      }
      const stored = await this.env.OAUTH_KV.get(linkedKey(login));
      if (!stored) {
        const pat = envPatFor(login);
        if (pat) return pat;
        throw new Error(`Account ${login} is not linked. Use github_connect_account first.`);
      }
      try {
        const record = JSON.parse(stored) as StoredTokenRecord;
        if (forceRefresh || (record.expires_at && Date.now() >= record.expires_at - 60_000)) {
          const refreshed = await refreshSecondaryToken(login);
          if (refreshed) return refreshed;
        }
        return await decryptToken({ iv: record.iv, ciphertext: record.ciphertext });
      } catch {
        const pat = envPatFor(login);
        if (pat) return pat;
        throw new Error(`Stored token for ${login} could not be decrypted. Reconnect that account.`);
      }
    };

    const apiForAccount = async (login: string, path: string, init: RequestInit = {}) => {
      let token = await getLinkedToken(login, false);
      let res = await fetch(`https://api.github.com${path}`, {
        ...init,
        headers: { ...headers, Authorization: `Bearer ${token}`, ...(init.headers as Record<string, string> | undefined) },
      });
      if (res.status === 401) {
        const refreshed = login.toLowerCase() === props.login.toLowerCase()
          ? await refreshPrimaryToken()
          : await refreshSecondaryToken(login);
        if (refreshed && refreshed !== token) {
          token = refreshed;
          res = await fetch(`https://api.github.com${path}`, {
            ...init,
            headers: { ...headers, Authorization: `Bearer ${token}`, ...(init.headers as Record<string, string> | undefined) },
          });
        }
      }
      return res;
    };

    const repoApiFor = (owner?: string, repo?: string) => {
      const targetOwner = owner?.trim() || props.login || this.env.GITHUB_OWNER;
      const targetRepo = repo?.trim() || this.env.GITHUB_REPO;
      if (!/^[A-Za-z0-9_.-]+$/.test(targetOwner) || !/^[A-Za-z0-9_.-]+$/.test(targetRepo) ||
          targetOwner === "." || targetOwner === ".." || targetRepo === "." || targetRepo === "..") {
        throw new Error("Invalid GitHub owner or repository name.");
      }
      return async (path: string, init: RequestInit = {}) =>
        apiForAccount(targetOwner, `/repos/${encodeURIComponent(targetOwner)}/${encodeURIComponent(targetRepo)}${path}`, init);
    };

    const result = (value: unknown) => ({
      content: [{ type: "text" as const, text: typeof value === "string" ? value : JSON.stringify(value, null, 2) }],
    });
    const fail = (status: number, body: string) => ({
      content: [{ type: "text" as const, text: `GitHub API error ${status}: ${body}` }],
      isError: true,
    });
    const readJson = async (response: Response) => {
      const body = await response.text();
      if (!response.ok) return { error: fail(response.status, body) };
      try { return { data: JSON.parse(body) as any }; }
      catch { return { error: fail(response.status, body || "Invalid JSON response") }; }
    };
    const encodePath = (path: string) => path.split("/").filter(Boolean).map(encodeURIComponent).join("/");
    const encodeBase64 = (value: string) => {
      const bytes = new TextEncoder().encode(value);
      let binary = "";
      for (let i = 0; i < bytes.length; i += 8192) binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
      return btoa(binary);
    };
    const decodeBase64 = (value: string) => {
      const normalized = value.replace(/\s/g, "");
      const binary = atob(normalized);
      const bytes = Uint8Array.from(binary, c => c.charCodeAt(0));
      return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    };
    const getFile = (path: string, ref?: string, owner?: string, repo?: string) => {
      const query = ref ? `?ref=${encodeURIComponent(ref)}` : "";
      return repoApiFor(owner, repo)(`/contents/${encodePath(path)}${query}`);
    };

    const readOAuthJson = async (response: Response) => {
      const body = await response.text();
      if (!body) {
        return { error: fail(response.ok ? 502 : response.status, `GitHub OAuth endpoint returned an empty response (HTTP ${response.status}).`) };
      }
      try {
        return { data: JSON.parse(body) as any };
      } catch {
        return { error: fail(response.ok ? 502 : response.status, `GitHub OAuth endpoint returned non-JSON content (HTTP ${response.status}): ${body.slice(0, 300)}`) };
      }
    };

    this.server.tool("github_connect_account", "Start GitHub Device Flow to link another GitHub account to this primary MCP identity", {}, async () => {
      const clientId = this.env.GITHUB_OAUTH_CLIENT_ID;
      if (!clientId) return fail(500, "GITHUB_OAUTH_CLIENT_ID is not configured in the Worker.");

      const response = await fetch("https://github.com/login/device/code", {
        method: "POST",
        headers: { Accept: "application/json", "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ client_id: clientId, scope: "read:user repo workflow" }),
      });
      const parsed = await readOAuthJson(response);
      if (parsed.error) return parsed.error;
      const data = parsed.data;
      if (!response.ok || !data?.device_code || !data?.user_code) {
        return fail(response.ok ? 502 : response.status, JSON.stringify(data ?? { error: "GitHub did not return a device code." }));
      }

      const authorizationId = crypto.randomUUID();
      await this.env.OAUTH_KV.put(`device-flow:${props.login}:${authorizationId}`, JSON.stringify({
        device_code: data.device_code, interval: Number(data.interval) || 5,
        expires_at: Date.now() + (Number(data.expires_in) || 900) * 1000,
      }), { expirationTtl: Number(data.expires_in) || 900 });
      return result({
        authorization_id: authorizationId,
        user_code: data.user_code,
        verification_uri: data.verification_uri || "https://github.com/login/device",
        expires_in: Number(data.expires_in) || 900,
        polling_interval_seconds: Number(data.interval) || 5,
        instructions: "Open verification_uri, enter user_code, approve access, then call github_poll_account_authorization with authorization_id.",
      });
    });

    this.server.tool("github_poll_account_authorization", "Poll a pending GitHub Device Flow authorization and securely link the approved account", {
      authorization_id: z.string().uuid(),
    }, async ({ authorization_id }) => {
      const key = `device-flow:${props.login}:${authorization_id}`;
      const stored = await this.env.OAUTH_KV.get(key);
      if (!stored) return fail(404, "Authorization request not found or expired. Start again with github_connect_account.");
      const pending = JSON.parse(stored) as { device_code: string; interval: number; expires_at: number };
      if (Date.now() >= pending.expires_at) {
        await this.env.OAUTH_KV.delete(key);
        return fail(410, "Device code expired. Start again with github_connect_account.");
      }
      const clientId = this.env.GITHUB_OAUTH_CLIENT_ID;
      if (!clientId) return fail(500, "GITHUB_OAUTH_CLIENT_ID is not configured in the Worker.");

      const response = await fetch("https://github.com/login/oauth/access_token", {
        method: "POST",
        headers: { Accept: "application/json", "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          client_id: clientId,
          device_code: pending.device_code,
          grant_type: "urn:ietf:params:oauth:grant-type:device_code",
        }),
      });
      const parsed = await readOAuthJson(response);
      if (parsed.error) return parsed.error;
      const data = parsed.data;
      if (data?.error === "authorization_pending") return result({ status: "pending", retry_after_seconds: pending.interval });
      if (data?.error === "slow_down") {
        pending.interval += 5;
        await this.env.OAUTH_KV.put(key, JSON.stringify(pending), { expirationTtl: Math.max(60, Math.ceil((pending.expires_at - Date.now()) / 1000)) });
        return result({ status: "slow_down", retry_after_seconds: pending.interval });
      }
      if (data?.error === "expired_token" || data?.error === "access_denied") {
        await this.env.OAUTH_KV.delete(key);
        return fail(400, data.error === "access_denied" ? "GitHub authorization was denied." : "Device code expired. Start again.");
      }
      if (!response.ok || !data?.access_token) return fail(response.ok ? 502 : response.status, JSON.stringify(data ?? { error: "GitHub did not return an access token." }));

      const linkedUserResponse = await fetch("https://api.github.com/user", {
        headers: { Authorization: `Bearer ${data.access_token}`, Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28", "User-Agent": "git-mcp" },
      });
      const linkedUserParsed = await readOAuthJson(linkedUserResponse);
      if (linkedUserParsed.error) return linkedUserParsed.error;
      const linkedUser = linkedUserParsed.data;
      if (!linkedUserResponse.ok || !linkedUser?.login) return fail(linkedUserResponse.ok ? 502 : linkedUserResponse.status, JSON.stringify(linkedUser ?? { error: "GitHub user response was missing a login." }));
      const expiresIn = Number(data.expires_in);
      const expiresAt = Number.isFinite(expiresIn) && expiresIn > 0 ? Date.now() + expiresIn * 1000 : null;
      const encrypted = await encryptToken(data.access_token);
      const encryptedRefresh = typeof data.refresh_token === "string" && data.refresh_token ? await encryptToken(data.refresh_token) : null;

      if (linkedUser.login.toLowerCase() === props.login.toLowerCase()) {
        currentPrimaryAccessToken = data.access_token;
        if (data.refresh_token) currentPrimaryRefreshToken = data.refresh_token;
        currentPrimaryExpiresAt = expiresAt;
        await this.env.OAUTH_KV.put(primarySessionKey(props.login), JSON.stringify({
          ...encrypted,
          ...(encryptedRefresh ? { refresh_iv: encryptedRefresh.iv, refresh_ciphertext: encryptedRefresh.ciphertext } : {}),
          expires_at: expiresAt,
          login: linkedUser.login,
          name: linkedUser.name || null,
          linked_at: new Date().toISOString(),
        } satisfies StoredTokenRecord));
        await this.env.OAUTH_KV.delete(key);
        return result({ status: "primary_refreshed", login: linkedUser.login, name: linkedUser.name || null });
      }

      await this.env.OAUTH_KV.put(linkedKey(linkedUser.login), JSON.stringify({
        ...encrypted,
        ...(encryptedRefresh ? { refresh_iv: encryptedRefresh.iv, refresh_ciphertext: encryptedRefresh.ciphertext } : {}),
        expires_at: expiresAt,
        login: linkedUser.login,
        name: linkedUser.name || null,
        linked_at: new Date().toISOString(),
      } satisfies StoredTokenRecord));
      await this.env.OAUTH_KV.delete(key);
      return result({ status: "linked", login: linkedUser.login, name: linkedUser.name || null });
    });

    this.server.tool("github_list_authorized_accounts", "List the primary GitHub identity and all additional linked accounts", {}, async () => {
      const prefix = `linked-account:${props.login.toLowerCase()}:`;
      const listed = await this.env.OAUTH_KV.list({ prefix });
      const linked = await Promise.all(listed.keys.map(async item => {
        const raw = await this.env.OAUTH_KV.get(item.name);
        if (!raw) return null;
        try {
          const account = JSON.parse(raw);
          return { login: account.login, name: account.name || null, linked_at: account.linked_at || null };
        } catch { return null; }
      }));
      return result({ primary: props.login, linked_accounts: linked.filter(Boolean) });
    });

    this.server.tool("github_disconnect_account", "Unlink an additional GitHub account from this primary MCP identity", {
      account: z.string().trim().min(1).max(100).regex(/^[A-Za-z0-9_.-]+$/),
    }, async ({ account }) => {
      if (account.toLowerCase() === props.login.toLowerCase()) return fail(400, "The primary account cannot be disconnected with this tool.");
      const key = linkedKey(account);
      const existing = await this.env.OAUTH_KV.get(key);
      if (!existing) return fail(404, `Account ${account} is not linked.`);
      await this.env.OAUTH_KV.delete(key);
      return result({ success: true, disconnected: account });
    });

    this.server.tool("github_authenticated_user", "Show which GitHub account is authorized for the current MCP OAuth session", {}, async () => {
      const r = await apiForAccount(props.login, "/user"); const j = await readJson(r);
      return j.error ?? result({ login: j.data.login, id: j.data.id, name: j.data.name, email: props.email });
    });

    this.server.tool("github_repo_info", "Get information about the selected GitHub repository", {
      owner: z.string().min(1).max(100).optional(), repo: z.string().min(1).max(100).optional(),
    }, async ({ owner, repo }) => {
      const r = await repoApiFor(owner, repo)(""); const j = await readJson(r);
      return j.error ?? result(j.data);
    });

    this.server.tool("github_create_repository", "Create a new GitHub repository for the authenticated or selected linked account", {
      owner: z.string().trim().min(1).max(100).regex(/^[A-Za-z0-9_.-]+$/).optional(),
      name: z.string().trim().min(1).max(100).regex(/^[A-Za-z0-9_.-]+$/).refine(n => n !== "." && n !== ".." && !n.toLowerCase().endsWith(".git")),
      description: z.string().max(350).optional(), private: z.boolean().default(true), auto_init: z.boolean().default(true),
      gitignore_template: z.string().max(100).optional(), license_template: z.string().max(100).optional(),
    }, async ({ owner, name, description, private: isPrivate, auto_init, gitignore_template, license_template }) => {
      const targetOwner = owner?.trim() || props.login;
      const body = { name, private: isPrivate, auto_init, ...(description !== undefined ? { description } : {}),
        ...(gitignore_template ? { gitignore_template } : {}), ...(license_template ? { license_template } : {}) };
      let r: Response;
      try {
        r = await apiForAccount(targetOwner, "/user/repos", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
      } catch (error) {
        return fail(400, error instanceof Error ? error.message : String(error));
      }
      const j = await readJson(r); if (j.error) return j.error;
      return result({ success: true, owner: j.data.owner?.login, repo: j.data.name, full_name: j.data.full_name,
        private: j.data.private, default_branch: j.data.default_branch, html_url: j.data.html_url, clone_url: j.data.clone_url });
    });

    this.server.tool("github_list_repositories", "List repositories accessible to the primary GitHub account and all linked accounts, grouped by account.", {
      owner: z.string().trim().min(1).max(100).regex(/^[A-Za-z0-9_.-]+$/).optional(),
    }, async ({ owner }) => {
      const accounts: string[] = [];
      if (owner) {
        accounts.push(owner);
      } else {
        accounts.push(props.login);
        let cursor: string | undefined;
        do {
          const listed = await this.env.OAUTH_KV.list({ prefix: `linked-account:${props.login.toLowerCase()}:`, ...(cursor ? { cursor } : {}) });
          for (const item of listed.keys) {
            const raw = await this.env.OAUTH_KV.get(item.name);
            if (!raw) continue;
            try {
              const account = JSON.parse(raw);
              if (account.login && !accounts.some(login => login.toLowerCase() === account.login.toLowerCase())) accounts.push(account.login);
            } catch { /* Ignore malformed linked-account records. */ }
          }
          cursor = listed.list_complete ? undefined : listed.cursor;
        } while (cursor);
      }

      const results = await Promise.all(accounts.map(async login => {
        try {
          const repositories: any[] = [];
          for (let page = 1; page <= 100; page++) {
            const response = await apiForAccount(login, `/user/repos?visibility=all&affiliation=owner,collaborator,organization_member&per_page=100&page=${page}&sort=updated&direction=desc`);
            const parsed = await readJson(response);
            if (parsed.error) return { account: login, error: parsed.error.content[0].text, repositories };
            const batch = Array.isArray(parsed.data) ? parsed.data : [];
            repositories.push(...batch.map((repo: any) => ({
              name: repo.name, full_name: repo.full_name, owner: repo.owner?.login,
              private: repo.private, fork: repo.fork, archived: repo.archived,
              default_branch: repo.default_branch, description: repo.description,
              html_url: repo.html_url, updated_at: repo.updated_at,
            })));
            if (batch.length < 100) break;
          }
          return { account: login, count: repositories.length, repositories };
        } catch (error) {
          return { account: login, error: error instanceof Error ? error.message : String(error), repositories: [] };
        }
      }));
      return result({ total_accounts: accounts.length, total_repositories: results.reduce((sum, item) => sum + item.repositories.length, 0), accounts: results });
    });

    this.server.tool("github_delete_repository", "Permanently delete a GitHub repository from the specified linked account.", {
      owner: z.string().trim().min(1).max(100).regex(/^[A-Za-z0-9_.-]+$/),
      repo: z.string().trim().min(1).max(100).regex(/^[A-Za-z0-9_.-]+$/),
    }, async ({ owner, repo }) => {
      let response: Response;
      try {
        response = await apiForAccount(owner, `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`, { method: "DELETE" });
      } catch (error) {
        return fail(400, error instanceof Error ? error.message : String(error));
      }
      if (response.status !== 204) return fail(response.status, await response.text());
      return result({ success: true, deleted: `${owner}/${repo}`, message: "Repository permanently deleted." });
    });

    this.server.tool("github_get_file", "Read a UTF-8 file from a GitHub repository and branch (returns decoded content and blob SHA)", {
      owner: z.string().min(1).max(100).optional(), repo: z.string().min(1).max(100).optional(),
      path: z.string().min(1), ref: z.string().optional(),
    }, async ({ path, ref, owner, repo }) => {
      const response = await getFile(path, ref, owner, repo);
      const j = await readJson(response); if (j.error) return j.error;
      if (j.data.type !== "file") return fail(400, "The specified path is not a file.");
      try {
        let text: string;
        if (typeof j.data.content === "string" && j.data.content.trim()) text = decodeBase64(j.data.content);
        else {
          const raw = await repoApiFor(owner, repo)(`/git/blobs/${j.data.sha}`, {
            headers: { Accept: "application/vnd.github.raw+json" },
          });
          if (!raw.ok) return fail(raw.status, await raw.text());
          text = await raw.text();
        }
        return result({ path: j.data.path, sha: j.data.sha, size: j.data.size, html_url: j.data.html_url, file_content: text });
      } catch (error) {
        return fail(500, `Unable to decode file content: ${error instanceof Error ? error.message : String(error)}`);
      }
    });

    this.server.tool("github_list_directory", "List files and directories in a repository path", {
      owner: z.string().min(1).max(100).optional(), repo: z.string().min(1).max(100).optional(),
      path: z.string().optional(), ref: z.string().optional(),
    }, async ({ path, ref, owner, repo }) => {
      const p = path ? `/contents/${encodePath(path)}` : "/contents";
      const query = ref ? `?ref=${encodeURIComponent(ref)}` : "";
      const r = await repoApiFor(owner, repo)(`${p}${query}`); const j = await readJson(r);
      if (j.error) return j.error;
      const items = Array.isArray(j.data) ? j.data : [j.data];
      return result(items.map((item: any) => ({ name: item.name, path: item.path, type: item.type, size: item.size, sha: item.sha, html_url: item.html_url })));
    });

    this.server.tool("github_create_file", "Create a new file and commit it to a branch", {
      owner: z.string().min(1).max(100).optional(), repo: z.string().min(1).max(100).optional(),
      path: z.string().min(1), content: z.string(), message: z.string().min(1), branch: z.string().min(1),
    }, async ({ path, content, message, branch, owner, repo }) => {
      const r = await repoApiFor(owner, repo)(`/contents/${encodePath(path)}`, { method: "PUT", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ message, content: encodeBase64(content), branch }) });
      const j = await readJson(r);
      return j.error ? j.error : result({ success: true, operation: "create", path: j.data.content?.path, commit: j.data.commit?.sha, commit_url: j.data.commit?.html_url });
    });

    this.server.tool("github_update_file", "Update an existing file and commit the changes", {
      owner: z.string().min(1).max(100).optional(), repo: z.string().min(1).max(100).optional(),
      path: z.string().min(1), content: z.string(), message: z.string().min(1), branch: z.string().min(1),
    }, async ({ path, content, message, branch, owner, repo }) => {
      const existing = await getFile(path, branch, owner, repo); const current = await readJson(existing);
      if (current.error) return current.error;
      if (current.data.type !== "file") return fail(400, "The specified path is not a file.");
      const r = await repoApiFor(owner, repo)(`/contents/${encodePath(path)}`, { method: "PUT", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ message, content: encodeBase64(content), sha: current.data.sha, branch }) });
      const j = await readJson(r);
      return j.error ? j.error : result({ success: true, operation: "update", path: j.data.content?.path, commit: j.data.commit?.sha, commit_url: j.data.commit?.html_url });
    });

    this.server.tool("github_delete_file", "Delete an existing file and commit the deletion", {
      owner: z.string().min(1).max(100).optional(), repo: z.string().min(1).max(100).optional(),
      path: z.string().min(1), message: z.string().min(1), branch: z.string().min(1),
    }, async ({ path, message, branch, owner, repo }) => {
      const existing = await getFile(path, branch, owner, repo); const current = await readJson(existing);
      if (current.error) return current.error;
      if (current.data.type !== "file") return fail(400, "The specified path is not a file.");
      const r = await repoApiFor(owner, repo)(`/contents/${encodePath(path)}`, { method: "DELETE", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ message, sha: current.data.sha, branch }) });
      const j = await readJson(r);
      return j.error ? j.error : result({ success: true, operation: "delete", path, commit: j.data.commit?.sha, commit_url: j.data.commit?.html_url });
    });

    this.server.tool("github_list_branches", "List branches in a GitHub repository", {
      owner: z.string().min(1).max(100).optional(), repo: z.string().min(1).max(100).optional(), per_page: z.number().int().min(1).max(100).optional(),
    }, async ({ per_page, owner, repo }) => {
      const r = await repoApiFor(owner, repo)(`/branches?per_page=${per_page ?? 30}`); const j = await readJson(r);
      if (j.error) return j.error;
      return result(j.data.map((b: any) => ({ name: b.name, commit_sha: b.commit?.sha, protected: b.protected })));
    });

    this.server.tool("github_create_branch", "Create a new branch from an existing branch", {
      owner: z.string().min(1).max(100).optional(), repo: z.string().min(1).max(100).optional(),
      branch_name: z.string().min(1), base_branch: z.string().min(1),
    }, async ({ branch_name, base_branch, owner, repo }) => {
      if (branch_name.startsWith("/") || branch_name.endsWith("/") || branch_name.includes("..") || /\s/.test(branch_name)) return fail(400, "Invalid branch name.");
      const source = await repoApiFor(owner, repo)(`/git/ref/heads/${encodeURIComponent(base_branch)}`); const sourceJson = await readJson(source);
      if (sourceJson.error) return sourceJson.error;
      const r = await repoApiFor(owner, repo)("/git/refs", { method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ref: `refs/heads/${branch_name}`, sha: sourceJson.data.object.sha }) });
      const j = await readJson(r);
      return j.error ? j.error : result({ success: true, branch: j.data.ref, sha: j.data.object?.sha });
    });

    this.server.tool("github_create_pull_request", "Create a pull request between two branches", {
      owner: z.string().min(1).max(100).optional(), repo: z.string().min(1).max(100).optional(),
      title: z.string().min(1), head: z.string().min(1), base: z.string().min(1), body: z.string().optional(), draft: z.boolean().optional(),
    }, async ({ title, head, base, body, draft, owner, repo }) => {
      const r = await repoApiFor(owner, repo)("/pulls", { method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ title, head, base, body: body ?? "", draft: draft ?? false }) });
      const j = await readJson(r);
      return j.error ? j.error : result({ success: true, number: j.data.number, title: j.data.title, state: j.data.state, html_url: j.data.html_url, head: j.data.head?.ref, base: j.data.base?.ref });
    });

    this.server.tool("github_list_issues", "List repository issues", {
      owner: z.string().min(1).max(100).optional(), repo: z.string().min(1).max(100).optional(),
      state: z.enum(["open", "closed", "all"]).optional(), per_page: z.number().int().min(1).max(100).optional(),
    }, async ({ state, per_page, owner, repo }) => {
      const r = await repoApiFor(owner, repo)(`/issues?state=${state ?? "open"}&per_page=${per_page ?? 20}`); const j = await readJson(r);
      if (j.error) return j.error;
      return result(j.data.filter((item: any) => !item.pull_request).map((item: any) => ({
        number: item.number, title: item.title, state: item.state, html_url: item.html_url, user: item.user?.login, labels: item.labels?.map((label: any) => label.name),
      })));
    });

    this.server.tool("github_create_issue", "Create a repository issue", {
      owner: z.string().min(1).max(100).optional(), repo: z.string().min(1).max(100).optional(),
      title: z.string().min(1), body: z.string().optional(), labels: z.array(z.string()).optional(),
    }, async ({ title, body, labels, owner, repo }) => {
      const r = await repoApiFor(owner, repo)("/issues", { method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ title, body: body ?? "", labels: labels ?? [] }) });
      const j = await readJson(r);
      return j.error ? j.error : result({ success: true, number: j.data.number, title: j.data.title, html_url: j.data.html_url });
    });

    this.server.tool("github_list_workflows", "List GitHub Actions workflows", {
      owner: z.string().min(1).max(100).optional(), repo: z.string().min(1).max(100).optional(),
    }, async ({ owner, repo }) => {
      const r = await repoApiFor(owner, repo)("/actions/workflows"); const j = await readJson(r);
      return j.error ? j.error : result(j.data.workflows);
    });

    this.server.tool("github_trigger_workflow", "Trigger a workflow_dispatch event", {
      owner: z.string().min(1).max(100).optional(), repo: z.string().min(1).max(100).optional(),
      workflow_id: z.string().min(1), ref: z.string().min(1),
    }, async ({ workflow_id, ref, owner, repo }) => {
      const r = await repoApiFor(owner, repo)(`/actions/workflows/${encodeURIComponent(workflow_id)}/dispatches`, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ref }),
      });
      if (r.status !== 204) return fail(r.status, await r.text());
      return result({ success: true, workflow_id, ref, message: "Workflow dispatch accepted by GitHub." });
    });

    this.server.tool("github_recent_workflow_runs", "List recent GitHub Actions workflow runs", {
      owner: z.string().min(1).max(100).optional(), repo: z.string().min(1).max(100).optional(), per_page: z.number().int().min(1).max(100).optional(),
    }, async ({ per_page, owner, repo }) => {
      const r = await repoApiFor(owner, repo)(`/actions/runs?per_page=${per_page ?? 10}`); const j = await readJson(r);
      if (j.error) return j.error;
      return result(j.data.workflow_runs.map((run: any) => ({ id: run.id, name: run.name, status: run.status, conclusion: run.conclusion, html_url: run.html_url, created_at: run.created_at, head_branch: run.head_branch })));
    });
  }
}

export default new OAuthProvider({
  apiHandler: GitMcp.serve("/mcp"),
  apiRoute: "/mcp",
  authorizeEndpoint: "/authorize",
  clientRegistrationEndpoint: "/register",
  defaultHandler: GitHubHandler as any,
  tokenEndpoint: "/token",
});
