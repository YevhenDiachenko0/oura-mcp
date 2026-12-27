# Oura MCP

Local stdio MCP server that gives read-only access to the user's own Oura Ring data. TypeScript, ES modules, Node 22+. The README covers installation and use.

## Commands
- `npm ci --ignore-scripts` installs dependencies. None of them needs an install script.
- `npm run build` compiles `src/` to `build/`. MCP clients run `build/index.js`, so changes take effect after a build and a client restart.
- `npm test` compiles to `build-test/` and runs every test with the Node test runner. To rerun only some of them after that: `node --test --test-name-pattern="refresh" "build-test/test/*.test.js"`.
- `npm run login` is interactive and needs a real terminal. Leave it to the user.
- `npm audit` should report 0 vulnerabilities.

## Layout
- `src/index.ts`: entry point, connects the provider to stdio
- `src/login.ts`: the sign-in command, with a localhost callback and pasting the address as a fallback
- `src/auth/oauth.ts`: authorization URL, state and PKCE checks, token requests
- `src/auth/credential_store.ts`: the credentials file and its lock
- `src/auth/oura_auth.ts`: picks the token to use and renews it
- `src/provider/oura_provider.ts`: the `endpoints` table, and all requests to the Oura API
- `oura-openapi.json`: Oura's API spec, the reference for endpoints and fields

## Adding or changing an endpoint
Edit the `endpoints` table in `oura_provider.ts`. Each entry becomes a `get_<name>` tool, and also a resource unless its `query` is `datetime`. Check names and fields against `oura-openapi.json`, then update the counts in `test/provider.test.ts` and the lists in the README.

## Rules
- Never write to stdout in the server: it carries the MCP protocol. Use stderr, and never log health data, tokens or request parameters.
- Error messages must not contain credentials or the token endpoint's response.
- Keep every tool read-only.
- Send the token only to `api.ouraring.com`, with a timeout and `redirect: 'error'`.
- Oura refresh tokens work once, and several clients can run this server at the same time. Refresh only inside `CredentialStore.withLock`, and read the file again after getting the lock.
- Oura no longer issues personal access tokens. `OURA_PERSONAL_ACCESS_TOKEN` stays for people who still have one.
- Oura's endpoints disagree on whether `start_date` and `end_date` are inclusive. `queryEndpoint` asks for one extra day on each side and trims the result. Keep that.
- Tests stay offline: pass a fake `fetch` instead of adding a setting that changes the API address, which could leak the token.
- When the version changes, update `package.json`, `USER_AGENT` in `oauth.ts` and the server version in `oura_provider.ts`.
