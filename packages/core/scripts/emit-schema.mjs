// Writes schema/euta-script.schema.json from the built package (run after tsc).
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { getJsonSchema } from '../dist/index.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
mkdirSync(join(root, 'schema'), { recursive: true });
writeFileSync(join(root, 'schema', 'euta-script.schema.json'), `${JSON.stringify(getJsonSchema(), null, 2)}\n`);
console.log('schema/euta-script.schema.json written');
