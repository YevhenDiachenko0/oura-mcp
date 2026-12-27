# Oura MCP Server

A local Model Context Protocol (MCP) server that lets Claude read your own Oura Ring data. It is read-only and only talks to Oura.

## Requirements
- Node.js 22 or newer ([nodejs.org](https://nodejs.org), LTS version)
- An Oura account with an active Oura Membership (Oura requires it for API access with Gen3 and newer rings)

## Install
Put this folder somewhere permanent, for example `oura-mcp` in your home folder. Then, in a terminal:
```
cd ~/oura-mcp
npm ci --ignore-scripts
npm run build
```

## Sign in to Oura
Oura stopped offering personal access tokens in December 2025, so you sign in through your own API application. You do this once.

1. Open [developer.ouraring.com](https://developer.ouraring.com), sign in with your Oura account and create an application. Any name and website will do.
2. Set the redirect URI to exactly `http://localhost:8765/callback`
3. Run `npm run login`, enter the Client ID and Client Secret, and approve access in the browser.

If the browser ends on an error page, copy its full address and paste it into the terminal. If Oura does not accept that redirect URI, register another one, start the login with `OURA_REDIRECT_URI=<that address> npm run login`, and paste the address the browser ends on.

The access is renewed automatically.

## Connect Claude

### Claude Desktop
Open Settings → Developer → Edit Config and add the server. If `mcpServers` already exists, add only the `oura` part to it.
```json
{
  "mcpServers": {
    "oura": {
      "command": "node",
      "args": ["/Users/YOUR_NAME/oura-mcp/build/index.js"]
    }
  }
}
```
Quit Claude completely and open it again. If the server does not start, replace `node` with the full path that `which node` prints (`where node` on Windows).

### Claude Code
```
claude mcp add --scope user oura -- node ~/oura-mcp/build/index.js
```

Then ask Claude something like "How did I sleep last night?"

## Privacy and security
- The credentials are in `~/.config/oura-mcp/credentials.json`, in plain text, readable only by your user account. Never share this file, and never send someone your Client Secret.
- What Claude asks for goes into your conversation with Claude. This includes health data, and the email address in your Oura profile if Claude reads the profile.
- No health data or credentials are written to logs.
- To disconnect, delete `credentials.json` and remove the application in your Oura account.

An existing personal access token still works for as long as Oura accepts it: set `OURA_PERSONAL_ACCESS_TOKEN` in the server's environment. It takes precedence over the sign-in above.

## Development
`npm test` runs the tests. They do not contact Oura and need no credentials.

## Available Resources
- `personal_info` - User profile
- `ring_configuration` - Ring hardware and firmware
- `daily_activity` - Activity summaries
- `daily_readiness` - Readiness scores
- `daily_sleep` - Sleep scores
- `sleep` - Detailed sleep periods
- `sleep_time` - Bedtime recommendations
- `workout` - Workouts
- `session` - Guided and unguided sessions
- `enhanced_tag` - Tags logged in the app
- `daily_spo2` - SpO2 measurements
- `rest_mode_period` - Rest mode periods
- `daily_stress` - Stress metrics
- `daily_resilience` - Resilience metrics
- `daily_cardiovascular_age` - Cardiovascular age
- `vO2_max` - VO2 max estimates

Date-based resources return the last 7 days.

## Available Tools
Every resource above is also available as a `get_<name>` tool, e.g. `get_daily_sleep`. All tools are read-only.

- Date-based tools take `startDate` and `endDate` (YYYY-MM-DD, both inclusive) and an optional `fields` list to return only some fields. Results are trimmed to the requested days, so `startDate` = `endDate` returns that single day for every data type.
- `get_heartrate` and `get_ring_battery_level` take optional `startDatetime` and `endDatetime` (ISO 8601), `latest` to return only the most recent sample, and `fields`. Without a range they return the last 24 hours.
- `get_personal_info` and `get_ring_configuration` take no arguments.

Paginated responses are fetched in full. Bulky high-resolution fields (`met` and `class_5_min` in daily activity, `movement_30_sec` and `sleep_phase_30_sec` in sleep) are left out unless requested via `fields`.
