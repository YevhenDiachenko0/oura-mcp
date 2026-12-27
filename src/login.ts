#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import { createInterface } from 'node:readline/promises';
import { Writable } from 'node:stream';
import { CredentialStore } from './auth/credential_store.js';
import { createAuthorizationRequest, exchangeCode, readAuthorizationCode } from './auth/oauth.js';

const REDIRECT_URI = process.env.OURA_REDIRECT_URI || 'http://localhost:8765/callback';
const LOGIN_TIMEOUT_MS = 10 * 60_000;

async function ask(question: string, options: { hidden?: boolean; signal?: AbortSignal } = {}): Promise<string> {
  const { hidden = false, signal } = options;
  // Readline echoes what is typed to its output, so a secret gets an output that drops everything.
  if (hidden) process.stdout.write(question);
  const output = hidden ? new Writable({ write: (_chunk, _encoding, done) => done() }) : process.stdout;
  const prompt = createInterface({ input: process.stdin, output, terminal: true });
  // Ctrl+C
  prompt.on('SIGINT', () => process.exit(130));
  try {
    return (await prompt.question(hidden ? '' : question, { signal })).trim();
  } finally {
    prompt.close();
    if (hidden) process.stdout.write('\n');
  }
}

function openBrowser(url: string): void {
  // No shell is involved, so nothing in the URL can be run as a command.
  const [command, args] =
    process.platform === 'darwin' ? ['open', [url]] :
    process.platform === 'win32' ? ['rundll32', ['url.dll,FileProtocolHandler', url]] :
    ['xdg-open', [url]];
  const child = spawn(command, args as string[], { stdio: 'ignore', detached: true });
  // The URL is printed as well, so a missing browser command is not fatal.
  child.on('error', () => {});
  child.unref();
}

// Waits for the browser to come back from Oura. Only this computer can reach the listener.
function listenForCode(redirectUri: URL, state: string, signal: AbortSignal): Promise<string> {
  return new Promise((resolve, reject) => {
    const server: Server = createServer((request, response) => {
      const reply = (status: number, text: string) => {
        response.writeHead(status, {
          'Content-Type': 'text/plain; charset=utf-8',
          'Cache-Control': 'no-store',
          'Referrer-Policy': 'no-referrer',
          'Connection': 'close'
        });
        response.end(text);
      };

      const url = URL.canParse(request.url ?? '', redirectUri.origin) ? new URL(request.url ?? '', redirectUri.origin) : undefined;
      if (request.method !== 'GET' || url?.pathname !== redirectUri.pathname) {
        return reply(404, 'Not found');
      }
      if (url.searchParams.get('state') !== state) {
        // Keep waiting: a stray request must not be able to cancel the login.
        return reply(400, 'This response does not belong to the current login.');
      }
      try {
        const code = readAuthorizationCode(url, state);
        reply(200, 'Signed in to Oura. You can close this tab and go back to the terminal.');
        resolve(code);
      } catch (error) {
        reply(400, 'Oura sign-in failed. See the terminal for details.');
        reject(error);
      }
      server.close();
    });
    server.on('error', reject);
    signal.addEventListener('abort', () => {
      server.close();
      server.closeAllConnections();
    });
    server.listen(Number(redirectUri.port || 80), redirectUri.hostname);
  });
}

async function pasteCode(state: string, signal: AbortSignal): Promise<string> {
  for (;;) {
    const answer = await ask('If the browser shows an error page instead, paste its full address here: ', { signal });
    if (!answer) continue;
    if (!URL.canParse(answer)) {
      console.log('That is not a full address. It should start with http.');
      continue;
    }
    return readAuthorizationCode(new URL(answer), state);
  }
}

async function main() {
  if (!process.stdin.isTTY) {
    throw new Error('Run this command in a terminal');
  }
  const store = new CredentialStore();
  const redirectUri = new URL(REDIRECT_URI);

  console.log('Register an API application at https://developer.ouraring.com');
  console.log(`with this exact redirect URI: ${REDIRECT_URI}\n`);
  const clientId = await ask('Client ID: ');
  const clientSecret = await ask('Client Secret (not shown while typing): ', { hidden: true });
  if (!clientId || !clientSecret) {
    throw new Error('Both the Client ID and the Client Secret are needed');
  }

  const request = createAuthorizationRequest(clientId, REDIRECT_URI);
  const done = new AbortController();
  const signal = AbortSignal.any([done.signal, AbortSignal.timeout(LOGIN_TIMEOUT_MS)]);
  const timedOut = new Promise<never>((_resolve, reject) => {
    signal.addEventListener('abort', () => reject(new Error('Login timed out')));
  });

  console.log(`\nOpening Oura in your browser. If nothing opens, use this address:\n${request.url}\n`);
  openBrowser(request.url);

  const attempts: Promise<string>[] = [pasteCode(request.state, signal)];
  if (redirectUri.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(redirectUri.hostname)) {
    attempts.push(listenForCode(redirectUri, request.state, signal).catch(error => {
      if ((error as NodeJS.ErrnoException).code === 'EADDRINUSE') {
        console.log(`\nPort ${redirectUri.port} is in use, so please paste the address when the browser returns.`);
        return new Promise<string>(() => {});
      }
      throw error;
    }));
  }
  // The ones that lose the race are aborted below; their rejections are expected.
  attempts.forEach(attempt => attempt.catch(() => {}));

  try {
    const code = await Promise.race([...attempts, timedOut]);
    const tokens = await exchangeCode({ clientId, clientSecret }, code, request.codeVerifier, REDIRECT_URI);
    await store.withLock(() => store.write({ clientId, clientSecret, ...tokens }));
    console.log(`\n\nSigned in. Credentials saved to ${store.path}, readable only by you.`);
  } finally {
    timedOut.catch(() => {});
    done.abort();
  }
}

main().then(
  () => process.exit(0),
  error => {
    console.error(`\nLogin failed: ${error instanceof Error ? error.message : error}`);
    process.exit(1);
  }
);
