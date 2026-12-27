#!/usr/bin/env node
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { OuraAuth } from './auth/oura_auth.js';
import { OuraProvider } from './provider/oura_provider.js';

async function main() {
  const auth = new OuraAuth({ accessToken: process.env.OURA_PERSONAL_ACCESS_TOKEN });
  await new OuraProvider(auth).getServer().connect(new StdioServerTransport());
}

main().catch(error => {
  console.error('Server error:', error instanceof Error ? error.message : error);
  process.exit(1);
});
