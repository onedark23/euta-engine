// Standalone fixture server for examples: `pnpm fixture` (PORT env, default 4173).
import { startFixtureServer } from './server.js';

const port = Number(process.env.PORT ?? 4173);
const s = await startFixtureServer(port);
console.log(`fixture site listening on ${s.url}`);
console.log(`  export BASE_URL=${s.url}`);
const stop = (): void => void s.close().then(() => process.exit(0));
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
