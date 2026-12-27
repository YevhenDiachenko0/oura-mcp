import { CredentialStore } from './credential_store.js';
import { refreshTokens, type Fetch } from './oauth.js';

const EXPIRY_MARGIN_MS = 60_000;

export interface OuraAuthOptions {
  // A fixed token, e.g. an existing personal access token. Takes precedence over the store.
  accessToken?: string;
  store?: CredentialStore;
  fetch?: Fetch;
}

export class OuraAuth {
  private readonly accessToken?: string;
  private readonly store: CredentialStore;
  private readonly fetchFn: Fetch;

  constructor(options: OuraAuthOptions = {}) {
    this.accessToken = options.accessToken?.trim() || undefined;
    this.store = options.store ?? new CredentialStore();
    this.fetchFn = options.fetch ?? fetch;
  }

  // Pass the token that Oura rejected to get a different one.
  // Returns undefined when there is nothing newer to try.
  async getAccessToken(rejected?: string): Promise<string | undefined> {
    if (this.accessToken) {
      return rejected ? undefined : this.accessToken;
    }

    const usable = (c: { accessToken: string; expiresAt: number }) =>
      c.accessToken !== rejected && c.expiresAt - EXPIRY_MARGIN_MS > Date.now();

    const current = await this.store.read();
    if (!current) {
      throw new Error('Not signed in to Oura. Run "npm run login" in the oura-mcp folder.');
    }
    if (usable(current)) {
      return current.accessToken;
    }

    return this.store.withLock(async () => {
      // Another process may have refreshed while this one waited for the lock.
      const latest = await this.store.read() ?? current;
      if (usable(latest)) {
        return latest.accessToken;
      }
      try {
        const tokens = await refreshTokens(latest, latest.refreshToken, this.fetchFn);
        await this.store.write({ ...latest, ...tokens });
        return tokens.accessToken;
      } catch (error) {
        throw new Error(
          `Could not renew the Oura sign-in: ${error instanceof Error ? error.message : 'unknown error'}. ` +
          'If this keeps happening, run "npm run login" again.'
        );
      }
    });
  }
}
