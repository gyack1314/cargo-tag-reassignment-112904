#!/usr/bin/env node
import { resolve } from 'node:path';
import { loadConfig } from './src/model.mjs';
import { runConfig } from './src/engine.mjs';

async function main() {
  if (process.argv.length > 3) throw new Error('用法：node cli.mjs [资料目录]');
  const directory = process.argv[2] ? resolve(process.argv[2]) : undefined;
  const config = await loadConfig(directory);
  const result = runConfig(config);
  console.log(JSON.stringify(result, null, 2));
}

main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
