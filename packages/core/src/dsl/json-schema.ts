import { z } from 'zod';
import { scriptSchema } from './schema.js';

export const JSON_SCHEMA_ID = 'https://euta.local/schema/euta-script.schema.json';

/** JSON Schema (draft-07) of the test script DSL, for editors and AI tools. */
export function getJsonSchema(): Record<string, unknown> {
  const schema = z.toJSONSchema(scriptSchema, { target: 'draft-07', io: 'input', unrepresentable: 'any' }) as Record<string, unknown>;
  return { $id: JSON_SCHEMA_ID, title: 'euta test script', ...schema };
}
