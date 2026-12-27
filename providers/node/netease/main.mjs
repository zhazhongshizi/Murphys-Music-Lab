import { createRunner } from '../shared/runner.mjs';
import { fileURLToPath } from 'node:url';
import Ajv from 'ajv/dist/2020.js';
import { NeteaseProvider } from './provider.mjs';
import { ProviderFault } from './transport.mjs';

export const runProvider = createRunner('netease', Ajv, ProviderFault);

if(process.argv[1]===fileURLToPath(import.meta.url))await runProvider(new NeteaseProvider());
