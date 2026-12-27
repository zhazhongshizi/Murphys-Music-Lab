import { createRunner } from '../shared/runner.mjs';
import { fileURLToPath } from 'node:url';
import Ajv from 'ajv/dist/2020.js';
import { BilibiliProvider } from './provider.mjs';
import { ProviderFault } from './fault.mjs';

export const runProvider = createRunner('bilibili', Ajv, ProviderFault);

if(process.argv[1]===fileURLToPath(import.meta.url))await runProvider(new BilibiliProvider());
