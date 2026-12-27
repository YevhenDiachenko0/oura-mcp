import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { USER_AGENT, type Fetch } from '../auth/oauth.js';
import type { OuraAuth } from '../auth/oura_auth.js';

const BASE_URL = 'https://api.ouraring.com/v2/usercollection';
const TIMEOUT_MS = 30_000;
const MAX_PAGES = 200;
const MAX_ERROR_LENGTH = 300;

// How an endpoint is queried: not at all, by a day range, or by a datetime range.
type QueryKind = 'none' | 'date' | 'datetime';

interface Endpoint {
  name: string;
  title: string;
  query: QueryKind;
  description: string;
  // Field holding the document's day, used to trim results to the requested range.
  dayField?: string;
  // Bulky fields stripped from tool responses unless explicitly requested via `fields`.
  omitByDefault?: string[];
}

interface ToolArgs {
  startDate?: string;
  endDate?: string;
  startDatetime?: string;
  endDatetime?: string;
  latest?: boolean;
  fields?: string;
}

const ERROR_HINTS: Record<number, string> = {
  401: 'the access token is invalid or expired',
  403: 'the token lacks the scope for this data type, or the Oura membership is inactive',
  429: 'rate limit exceeded (5000 requests per 5 minutes)'
};

function shiftDay(day: string, delta: number): string {
  const date = new Date(`${day}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + delta);
  return date.toISOString().split('T')[0];
}

// Today in the computer's time zone, which is how Oura labels days.
function today(): string {
  const now = new Date();
  return new Date(now.getTime() - now.getTimezoneOffset() * 60_000).toISOString().split('T')[0];
}

export class OuraProvider {
  private readonly server = new McpServer({ name: 'oura-provider', version: '1.2.0' });

  constructor(private readonly auth: OuraAuth, private readonly fetchFn: Fetch = fetch) {
    this.initializeResources();
  }

  private async requestOura(endpoint: string, params: Record<string, string>): Promise<any> {
    const url = new URL(`${BASE_URL}/${endpoint}`);
    url.search = new URLSearchParams(params).toString();

    const send = (token: string) => this.fetchFn(url, {
      headers: { 'Authorization': `Bearer ${token}`, 'User-Agent': USER_AGENT },
      redirect: 'error',
      signal: AbortSignal.timeout(TIMEOUT_MS)
    });

    const token = await this.auth.getAccessToken();
    let response = await send(token!);
    if (response.status === 401) {
      const renewed = await this.auth.getAccessToken(token);
      if (renewed) response = await send(renewed);
    }

    if (!response.ok) {
      const hint = ERROR_HINTS[response.status];
      const body = (await response.text()).slice(0, MAX_ERROR_LENGTH);
      throw new Error(
        `Failed to fetch ${endpoint}: HTTP ${response.status}` +
        (hint ? ` (${hint})` : '') +
        (body ? ` - ${body}` : '')
      );
    }

    return response.json();
  }

  // Fetches an endpoint, following next_token until every page has been collected.
  private async fetchOuraData(endpoint: string, params: Record<string, string> = {}): Promise<any> {
    const firstPage = await this.requestOura(endpoint, params);
    if (!Array.isArray(firstPage?.data)) {
      return firstPage;
    }

    const data: any[] = [...firstPage.data];
    let nextToken = firstPage.next_token;
    for (let pages = 1; nextToken; pages++) {
      if (pages >= MAX_PAGES) {
        throw new Error(`Too much data for ${endpoint}. Ask for a shorter time range.`);
      }
      const page = await this.requestOura(endpoint, { ...params, next_token: nextToken });
      if (!Array.isArray(page?.data)) {
        throw new Error(`Oura sent an unexpected response for ${endpoint}`);
      }
      // Not push(...page.data): spreading a very large page overflows the stack.
      for (const item of page.data) data.push(item);
      nextToken = page.next_token;
    }

    return { data };
  }

  private async queryEndpoint(endpoint: Endpoint, args: ToolArgs): Promise<any> {
    const { name, query, dayField = 'day', omitByDefault = [] } = endpoint;
    const params: Record<string, string> = {};
    const requestedFields = args.fields?.split(',').map(f => f.trim()).filter(Boolean) ?? [];

    if (requestedFields.length > 0) {
      // Keep the day field so results can still be trimmed to the requested range.
      params.fields = [...new Set(query === 'date' ? [...requestedFields, dayField] : requestedFields)].join(',');
    }

    if (query === 'date' && args.startDate && args.endDate) {
      if (args.startDate > args.endDate) {
        throw new Error('startDate must be on or before endDate');
      }
      // The API disagrees between endpoints on whether start_date/end_date are inclusive
      // (e.g. sleep matches day in (start, end], daily_activity day in [start, end)).
      // Widen the window by a day on each side and trim by day for consistent inclusive ranges.
      params.start_date = shiftDay(args.startDate, -1);
      params.end_date = shiftDay(args.endDate, 1);
    } else if (query === 'datetime') {
      if (args.startDatetime && args.endDatetime && Date.parse(args.startDatetime) > Date.parse(args.endDatetime)) {
        throw new Error('startDatetime must be before endDatetime');
      }
      if (args.startDatetime) params.start_datetime = args.startDatetime;
      if (args.endDatetime) params.end_datetime = args.endDatetime;
      if (args.latest) params.latest = 'true';
    }

    const result = await this.fetchOuraData(name, params);
    if (!Array.isArray(result?.data)) {
      return result;
    }

    let data: any[] = result.data;
    if (query === 'date' && args.startDate && args.endDate) {
      const { startDate, endDate } = args;
      data = data.filter(d => !d[dayField] || (d[dayField] >= startDate && d[dayField] <= endDate));
    }

    const omitted = omitByDefault.filter(field => !requestedFields.includes(field));
    if (omitted.length > 0) {
      data = data.map(d => Object.fromEntries(Object.entries(d).filter(([key]) => !omitted.includes(key))));
    }

    return { data };
  }

  private initializeResources(): void {
    // Input schemas shared by the tools, keyed by how the endpoint is queried
    const day = z.iso.date('Expected a real date as YYYY-MM-DD');
    const fields = z.string().regex(/^[\w\s,]*$/, 'Expected field names separated by commas').optional().describe(
      "Optional comma-separated list of fields to return, e.g. 'score,contributors'. Identifier and day/timestamp fields are always included. Omit to return the default field set."
    );
    const inputSchemas: Record<QueryKind, z.ZodRawShape> = {
      none: {},
      date: {
        startDate: day.describe("First day to include, in YYYY-MM-DD format"),
        endDate: day.describe("Last day to include (inclusive), in YYYY-MM-DD format"),
        fields
      },
      datetime: {
        startDatetime: z.iso.datetime({ offset: true }).optional().describe("Start of the time range as ISO 8601 datetime, e.g. 2026-10-13T08:00:00+02:00"),
        endDatetime: z.iso.datetime({ offset: true }).optional().describe("End of the time range as ISO 8601 datetime, e.g. 2026-10-13T20:00:00+02:00"),
        latest: z.boolean().optional().describe("If true, return only the most recent sample and ignore the time range"),
        fields
      }
    };

    // Add resources and tools for each endpoint
    const endpoints: Endpoint[] = [
      {
        name: 'personal_info',
        title: 'Personal Info',
        query: 'none',
        description: 'Get the user profile. Returns JSON with: id, age (years), weight (kg), height (m), biological_sex, email'
      },
      {
        name: 'ring_configuration',
        title: 'Ring Configuration',
        query: 'none',
        description: 'Get the Oura ring(s) paired with the account. Returns JSON list with: id, color, design, firmware_version, hardware_type (gen3, gen4, or5, ...), set_up_at, size (US)'
      },
      {
        name: 'daily_activity',
        title: 'Daily Activity',
        query: 'date',
        omitByDefault: ['class_5_min', 'met'],
        description: 'Get daily activity summaries (a day runs from 4 a.m. to 4 a.m.). Returns JSON list with: id, day, timestamp, score (1-100), steps, active_calories, total_calories, target_calories (kcal), equivalent_walking_distance, target_meters, meters_to_target (meters), high/medium/low_activity_time, sedentary_time, resting_time, non_wear_time (seconds), high/medium/low_activity_met_minutes, sedentary_met_minutes, average_met_minutes, inactivity_alerts, contributors (meet_daily_targets, move_every_hour, recovery_time, stay_active, training_frequency, training_volume). Per-minute MET samples (met) and 5-minute activity classes (class_5_min) are omitted unless requested via fields'
      },
      {
        name: 'daily_readiness',
        title: 'Daily Readiness',
        query: 'date',
        description: 'Get daily readiness scores. Returns JSON list with: id, day, timestamp, score (1-100), temperature_deviation, temperature_trend_deviation (degrees Celsius), contributors (activity_balance, body_temperature, hrv_balance, previous_day_activity, previous_night, recovery_index, resting_heart_rate, sleep_balance, sleep_regularity)'
      },
      {
        name: 'daily_sleep',
        title: 'Daily Sleep',
        query: 'date',
        description: 'Get daily sleep scores. The day is the date the user woke up. Returns JSON list with: id, day, timestamp, score (1-100), contributors (deep_sleep, efficiency, latency, rem_sleep, restfulness, timing, total_sleep)'
      },
      {
        name: 'sleep',
        title: 'Sleep Periods',
        query: 'date',
        omitByDefault: ['movement_30_sec', 'sleep_phase_30_sec', 'ring_id'],
        description: 'Get detailed sleep periods, including naps. A day can have several periods; the day is the date the user woke up. Returns JSON list with: id, day, type (long_sleep, sleep, late_nap, rest, deleted), period, bedtime_start, bedtime_end, total_sleep_duration, time_in_bed, awake_time, light_sleep_duration, deep_sleep_duration, rem_sleep_duration, latency (seconds), efficiency (1-100), restless_periods, average_breath (breaths/min), average_heart_rate, lowest_heart_rate (bpm), average_hrv (ms), heart_rate and hrv (5-minute samples), sleep_phase_5_min and app_sleep_phase_5_min (1=deep, 2=light, 3=REM, 4=awake), readiness, readiness_score_delta, sleep_score_delta, low_battery_alert, sleep_algorithm_version, sleep_analysis_reason. 30-second movement_30_sec and sleep_phase_30_sec are omitted unless requested via fields'
      },
      {
        name: 'sleep_time',
        title: 'Bedtime Recommendation',
        query: 'date',
        description: 'Get recommended bedtime windows. Returns JSON list with: id, day, recommendation (improve_efficiency, earlier_bedtime, later_bedtime, earlier_wake_up_time, later_wake_up_time, follow_optimal_bedtime), status (not_enough_nights, not_enough_recent_nights, bad_sleep_quality, only_recommended_found, optimal_found), optimal_bedtime (day_tz, start_offset, end_offset in seconds from midnight)'
      },
      {
        name: 'workout',
        title: 'Workouts',
        query: 'date',
        description: 'Get workouts, both auto-detected and manually logged. Returns JSON list with: id, day, activity (e.g. walking, cycling, running), calories (kcal), distance (meters), intensity (easy, moderate, hard), label, source (manual, autodetected, confirmed, workout_heart_rate, live_third_party_heart_rate, live_oura_heart_rate), start_datetime, end_datetime'
      },
      {
        name: 'session',
        title: 'Sessions',
        query: 'date',
        description: 'Get guided or unguided sessions recorded in the Oura app. Returns JSON list with: id, day, type (breathing, meditation, nap, relaxation, rest, body_status), mood (bad, worse, same, good, great), start_datetime, end_datetime, heart_rate, heart_rate_variability, motion_count (sampled time series)'
      },
      {
        name: 'enhanced_tag',
        title: 'Tags',
        query: 'date',
        dayField: 'start_day',
        description: 'Get tags the user logged in the Oura app (lifestyle choices, habits, symptoms, mood, environment). Returns JSON list with: id, tag_type_code (null for text-only tags, custom for custom tags), custom_name, comment, start_day, end_day, start_time, end_time (end is null for tags without duration)'
      },
      {
        name: 'daily_spo2',
        title: 'Daily SpO2',
        query: 'date',
        description: 'Get nightly blood oxygen saturation. Returns JSON list with: id, day, spo2_percentage (average), breathing_disturbance_index'
      },
      {
        name: 'rest_mode_period',
        title: 'Rest Mode Periods',
        query: 'date',
        dayField: 'start_day',
        description: 'Get rest mode periods, used when the user is sick or recovering. Returns JSON list with: id, start_day, end_day, start_time, end_time, episodes (tags, timestamp)'
      },
      {
        name: 'daily_stress',
        title: 'Daily Stress',
        query: 'date',
        description: 'Get daytime stress and recovery. Returns JSON list with: id, day, day_summary (restored, normal, stressful), stress_high, recovery_high (seconds spent in the high stress / high recovery zone)'
      },
      {
        name: 'daily_resilience',
        title: 'Daily Resilience',
        query: 'date',
        description: 'Get long-term resilience, i.e. the ability to withstand physiological stress. Returns JSON list with: id, day, level (limited, adequate, solid, strong, exceptional), contributors (sleep_recovery, daytime_recovery, stress)'
      },
      {
        name: 'daily_cardiovascular_age',
        title: 'Cardiovascular Age',
        query: 'date',
        description: 'Get estimated cardiovascular age. Returns JSON list with: id, day, vascular_age (years), pulse_wave_velocity (m/s)'
      },
      {
        name: 'vO2_max',
        title: 'VO2 Max',
        query: 'date',
        description: 'Get estimated VO2 max (cardio capacity); estimates are sparse, from walking tests in the Oura app. Returns JSON list with: id, day, timestamp, vo2_max (ml/kg/min)'
      },
      {
        name: 'heartrate',
        title: 'Heart Rate',
        query: 'datetime',
        omitByDefault: ['timestamp_unix', 'producer_timestamp'],
        description: 'Get heart rate samples recorded day and night. Returns JSON list with: timestamp (UTC), bpm, source (awake, rest, sleep, session, live, workout). Without a time range, returns the last 24 hours. Responses are large (about 1,500 samples per day): query a few hours at a time, prefer get_sleep for overnight averages, or set latest for the current value'
      },
      {
        name: 'ring_battery_level',
        title: 'Ring Battery Level',
        query: 'datetime',
        omitByDefault: ['timestamp_unix', 'producer_timestamp'],
        description: 'Get ring battery level samples, recorded about hourly. Returns JSON list with: timestamp (UTC), level (percent 0-100), charging, in_charger. Without a time range, returns the last 24 hours. Set latest to get the current battery level'
      }
    ];

    // Add resources
    endpoints.filter(e => e.query !== 'datetime').forEach((endpoint) => {
      this.server.registerResource(
        endpoint.name,
        `oura://${endpoint.name}`,
        { title: endpoint.title, description: endpoint.description, mimeType: 'application/json' },
        async (uri) => {
          // For date-based resources, fetch last 7 days by default
          const endDate = today();
          const data = await this.queryEndpoint(endpoint, { startDate: shiftDay(endDate, -6), endDate });

          return {
            contents: [{
              uri: uri.href,
              mimeType: 'application/json',
              text: JSON.stringify(data, null, 2)
            }]
          };
        }
      );
    });

    // Add tools
    endpoints.forEach((endpoint) => {
      this.server.registerTool(
        `get_${endpoint.name}`,
        {
          title: endpoint.title,
          description: endpoint.description,
          inputSchema: inputSchemas[endpoint.query],
          annotations: { readOnlyHint: true }
        },
        async (args: ToolArgs) => {
          const data = await this.queryEndpoint(endpoint, args);

          return {
            content: [{
              type: "text",
              text: JSON.stringify(data)
            }]
          };
        }
      );
    });
  }

  getServer(): McpServer {
    return this.server;
  }
}
