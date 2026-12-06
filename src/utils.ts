/**
 * Constructs an authorization URL for an upstream service.
 */
export function getUpstreamAuthorizeUrl({
	upstream_url,
	client_id,
	scope,
	redirect_uri,
	state,
}: {
	upstream_url: string;
	client_id: string;
	scope: string;
	redirect_uri: string;
	state?: string;
}) {
	const upstream = new URL(upstream_url);
	upstream.searchParams.set("client_id", client_id);
	upstream.searchParams.set("redirect_uri", redirect_uri);
	upstream.searchParams.set("scope", scope);
	if (state) upstream.searchParams.set("state", state);
	upstream.searchParams.set("response_type", "code");
	return upstream.href;
}

export type UpstreamTokenBundle = {
	accessToken: string;
	refreshToken?: string | null;
	expiresAt?: number | null;
};

/**
 * Fetches an authorization token (and optional refresh token) from GitHub.
 */
export async function fetchUpstreamAuthToken({
	client_id,
	client_secret,
	code,
	redirect_uri,
	upstream_url,
}: {
	code: string | undefined;
	upstream_url: string;
	client_secret: string;
	redirect_uri: string;
	client_id: string;
}): Promise<[UpstreamTokenBundle, null] | [null, Response]> {
	if (!code) {
		return [null, new Response("Missing code", { status: 400 })];
	}

	const resp = await fetch(upstream_url, {
		body: new URLSearchParams({ client_id, client_secret, code, redirect_uri }).toString(),
		headers: {
			Accept: "application/json",
			"Content-Type": "application/x-www-form-urlencoded",
		},
		method: "POST",
	});
	if (!resp.ok) {
		console.log(await resp.text());
		return [null, new Response("Failed to fetch access token", { status: 500 })];
	}
	const data = (await resp.json()) as {
		access_token?: string;
		refresh_token?: string;
		expires_in?: number | string;
		error?: string;
		error_description?: string;
	};
	if (!data?.access_token) {
		return [null, new Response(data?.error_description || data?.error || "Missing access token", { status: 400 })];
	}
	const expiresIn = Number(data.expires_in);
	return [
		{
			accessToken: data.access_token,
			refreshToken: data.refresh_token || null,
			expiresAt: Number.isFinite(expiresIn) && expiresIn > 0 ? Date.now() + expiresIn * 1000 : null,
		},
		null,
	];
}

/**
 * Exchanges a GitHub App user refresh_token for a fresh access_token + refresh_token pair.
 */
export async function refreshGitHubAccessToken({
	client_id,
	client_secret,
	refresh_token,
}: {
	client_id: string;
	client_secret: string;
	refresh_token: string;
}): Promise<UpstreamTokenBundle | null> {
	const resp = await fetch("https://github.com/login/oauth/access_token", {
		method: "POST",
		headers: {
			Accept: "application/json",
			"Content-Type": "application/x-www-form-urlencoded",
		},
		body: new URLSearchParams({
			client_id,
			client_secret,
			grant_type: "refresh_token",
			refresh_token,
		}).toString(),
	});
	if (!resp.ok) return null;
	const data = (await resp.json()) as {
		access_token?: string;
		refresh_token?: string;
		expires_in?: number | string;
	};
	if (!data?.access_token) return null;
	const expiresIn = Number(data.expires_in);
	return {
		accessToken: data.access_token,
		refreshToken: data.refresh_token || refresh_token,
		expiresAt: Number.isFinite(expiresIn) && expiresIn > 0 ? Date.now() + expiresIn * 1000 : null,
	};
}

// Context from the auth process, encrypted & stored in the auth token
// and provided to the DurableMCP as this.props
export type Props = {
	login: string;
	name: string;
	email: string;
	accessToken: string;
	refreshToken?: string | null;
	expiresAt?: number | null;
};
