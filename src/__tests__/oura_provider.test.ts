import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

describe('OuraProvider', () => {
  let client: Client;

  beforeAll(async () => {
    // Start the server process
    const serverPath = join(__dirname, '../../build/index.js');
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [serverPath],
      env: {
        OURA_PERSONAL_ACCESS_TOKEN: process.env.OURA_PERSONAL_ACCESS_TOKEN ?? '',
      }
    });

    client = new Client({
      name: 'test-client',
      version: '1.0.0',
    });

    await client.connect(transport);
  });

  afterAll(async () => {
    await client?.close();
  });

  it('should list available resources', async () => {
    const { resources } = await client.listResources();
    expect(resources).toContainEqual(
      expect.objectContaining({
        name: 'personal_info',
      })
    );
  });

  it('should list available tools as read-only', async () => {
    const { tools } = await client.listTools();
    const names = tools.map(tool => tool.name);
    expect(names).toEqual(expect.arrayContaining([
      'get_personal_info',
      'get_daily_sleep',
      'get_enhanced_tag',
      'get_heartrate',
      'get_ring_battery_level',
    ]));
    tools.forEach(tool => expect(tool.annotations?.readOnlyHint).toBe(true));
  });

  it('should fetch personal info', async () => {
    const resource = await client.readResource({
      uri: 'oura://personal_info'
    });
    expect(resource).toBeDefined();
  });

  it('should return only the requested day for a single-day range', async () => {
    const day = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString().split('T')[0];
    const result: any = await client.callTool({
      name: 'get_daily_activity',
      arguments: {
        startDate: day,
        endDate: day,
      },
    });
    const { data } = JSON.parse(result.content[0].text);
    data.forEach((doc: { day: string }) => expect(doc.day).toBe(day));
  });

  it('should reject malformed dates', async () => {
    const result: any = await client.callTool({
      name: 'get_daily_sleep',
      arguments: {
        startDate: '14-10-2026',
        endDate: '2026-10-14',
      },
    });
    expect(result.isError).toBe(true);
  });
});
