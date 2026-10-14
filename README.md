# Oura MCP Server

A Model Context Protocol (MCP) server for accessing Oura Ring data.

## Setup

### Prerequisites
- Node.js (v16+)
- Oura account

### Installation
1. Clone the repository
2. Run: 
```
npm install
npm run build
```
## Configuration

### Obtaining Credentials
1. Log in to [Oura Cloud Console](https://cloud.ouraring.com/)
2. Get either:
   - [Personal Access Token](https://cloud.ouraring.com/personal-access-tokens) (for testing)
   - [OAuth2 Credentials](https://cloud.ouraring.com/oauth/applications) (for production)

### Environment Variables
Create a `.env` file:
```
# Option 1: Personal Access Token
OURA_PERSONAL_ACCESS_TOKEN=your_token

# Option 2: OAuth2 credentials
OURA_CLIENT_ID=your_client_id
OURA_CLIENT_SECRET=your_client_secret
OURA_REDIRECT_URI=http://localhost:3000/callback
```

## Usage

### Testing
```
node test.js <tool_name> <date>
```
Example: `node test.js get_daily_sleep 2023-05-01`

### Claude Desktop Integration
Add to Claude Desktop's config (Settings → Developer → Edit Config):
```json
{
    "mcpServers": {
        "oura": {
            "command": "node",
            "args": ["/absolute/path/to/oura-mcp/build/index.js"],
            "env": {"OURA_PERSONAL_ACCESS_TOKEN": "your_token"}
        }
    }
}
```
Restart Claude Desktop after saving. See [MCP docs](https://modelcontextprotocol.io/quickstart/user) for details.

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
