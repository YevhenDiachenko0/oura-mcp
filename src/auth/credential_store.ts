import { randomUUID } from 'node:crypto';
import { chmod, mkdir, open, readFile, rename, rm, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { z } from 'zod';

const credentialsSchema = z.object({
  clientId: z.string().min(1),
  clientSecret: z.string().min(1),
  accessToken: z.string().min(1),
  refreshToken: z.string().min(1),
  // Milliseconds since the epoch
  expiresAt: z.number()
});

export type OuraCredentials = z.infer<typeof credentialsSchema>;

const LOCK_STALE_MS = 60_000;
const LOCK_WAIT_MS = 75_000;

// Keeps the OAuth credentials in one file that only the current user can read.
export class CredentialStore {
  constructor(readonly path: string = join(homedir(), '.config', 'oura-mcp', 'credentials.json')) {}

  async read(): Promise<OuraCredentials | undefined> {
    let text: string;
    try {
      text = await readFile(this.path, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw error;
    }
    try {
      return credentialsSchema.parse(JSON.parse(text));
    } catch {
      // Do not include the parse error: it can quote the file, which holds secrets.
      throw new Error(`The credentials file ${this.path} is damaged. Run "npm run login" again.`);
    }
  }

  // Writes to a temporary file first, so a crash cannot leave a half-written file.
  async write(credentials: OuraCredentials): Promise<void> {
    await this.ensureDirectory();
    const temporary = `${this.path}.${randomUUID()}.tmp`;
    try {
      const file = await open(temporary, 'wx', 0o600);
      try {
        await file.writeFile(JSON.stringify(credentials, null, 2));
        await file.sync();
      } finally {
        await file.close();
      }
      await rename(temporary, this.path);
    } finally {
      await rm(temporary, { force: true });
    }
  }

  // Oura refresh tokens work once. Several MCP clients can run this server at the same
  // time, so only one process at a time may refresh.
  async withLock<T>(action: () => Promise<T>): Promise<T> {
    await this.ensureDirectory();
    const lock = `${this.path}.lock`;
    const deadline = Date.now() + LOCK_WAIT_MS;

    for (;;) {
      try {
        await (await open(lock, 'wx', 0o600)).close();
        break;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      }
      const info = await stat(lock).catch(() => undefined);
      if (info && Date.now() - info.mtimeMs > LOCK_STALE_MS) {
        await rm(lock, { force: true });
      } else if (Date.now() > deadline) {
        throw new Error('Timed out waiting for another Oura token refresh to finish');
      } else {
        await sleep(100);
      }
    }

    try {
      return await action();
    } finally {
      await rm(lock, { force: true });
    }
  }

  private async ensureDirectory(): Promise<void> {
    const directory = dirname(this.path);
    await mkdir(directory, { recursive: true, mode: 0o700 });
    await chmod(directory, 0o700);
  }
}
