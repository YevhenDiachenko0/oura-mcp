import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';

const AUTHORIZE_URL = 'https://cloud.ouraring.com/oauth/authorize';
const TOKEN_URL = 'https://api.ouraring.com/oauth/token';
const TIMEOUT_MS = 30_000;

export const USER_AGENT = 'oura-mcp/1.2.0';

export type Fetch = typeof fetch;

const tokenResponseSchema = z.object({
  access_token: z.string().min(1),
  refresh_token: z.string().min(1),
  expires_in: z.number().positive()
});

export interface OuraTokens {
  accessToken: string;
  refreshToken: string;
  expiresAt: number;
}

export interface OAuthClient {
  clientId: string;
  clientSecret: string;
}

export interface AuthorizationRequest {
  url: string;
  state: string;
  codeVerifier: string;
}

export function createAuthorizationRequest(clientId: string, redirectUri: string): AuthorizationRequest {
  const state = randomBytes(32).toString('base64url');
  const codeVerifier = randomBytes(32).toString('base64url');
  const url = new URL(AUTHORIZE_URL);
  // No scope parameter: Oura then offers every scope and the user picks on the consent page.
  url.search = new URLSearchParams({
    response_type: 'code',
    client_id: clientId,
    redirect_uri: redirectUri,
    state,
    code_challenge: createHash('sha256').update(codeVerifier).digest('base64url'),
    code_challenge_method: 'S256'
  }).toString();
  return { url: url.toString(), state, codeVerifier };
}

// Returns the authorization code from the URL that Oura redirected to.
export function readAuthorizationCode(redirected: URL, expectedState: string): string {
  const state = Buffer.from(redirected.searchParams.get('state') ?? '');
  const expected = Buffer.from(expectedState);
  if (state.length !== expected.length || !timingSafeEqual(state, expected)) {
    throw new Error('The sign-in response does not belong to this login attempt (state mismatch)');
  }
  const error = redirected.searchParams.get('error');
  if (error) {
    throw new Error(error === 'access_denied' ? 'Access was denied on the Oura page' : `Oura returned an error: ${error}`);
  }
  const code = redirected.searchParams.get('code');
  if (!code) {
    throw new Error('The sign-in response has no authorization code');
  }
  return code;
}

export function exchangeCode(
  client: OAuthClient, code: string, codeVerifier: string, redirectUri: string, fetchFn: Fetch = fetch
): Promise<OuraTokens> {
  return requestTokens(client, {
    grant_type: 'authorization_code',
    code,
    code_verifier: codeVerifier,
    redirect_uri: redirectUri
  }, fetchFn);
}

export function refreshTokens(client: OAuthClient, refreshToken: string, fetchFn: Fetch = fetch): Promise<OuraTokens> {
  return requestTokens(client, { grant_type: 'refresh_token', refresh_token: refreshToken }, fetchFn);
}

async function requestTokens(client: OAuthClient, params: Record<string, string>, fetchFn: Fetch): Promise<OuraTokens> {
  const response = await fetchFn(TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'User-Agent': USER_AGENT },
    body: new URLSearchParams({ ...params, client_id: client.clientId, client_secret: client.clientSecret }),
    redirect: 'error',
    signal: AbortSignal.timeout(TIMEOUT_MS)
  });
  if (!response.ok) {
    // The body is left out on purpose, so that no credential can reach a log.
    throw new Error(`Oura rejected the sign-in request (HTTP ${response.status})`);
  }
  const parsed = tokenResponseSchema.safeParse(await response.json().catch(() => undefined));
  if (!parsed.success) {
    throw new Error('Oura sent an unexpected sign-in response');
  }
  return {
    accessToken: parsed.data.access_token,
    refreshToken: parsed.data.refresh_token,
    expiresAt: Date.now() + parsed.data.expires_in * 1000
  };
}
