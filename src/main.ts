import { resolve } from 'node:path';
import { Store } from './store.js';
import { seedDemo } from './seed.js';
import { createApp } from './server.js';
import { requestAccessConfig } from './access.js';
import { wordnetConfig, wordnetLookup, wordnetSearch } from './wordnet.js';
import { ccConfig, ccLookup, ccSearch } from './concept-clusters.js';
import { wikidataConfig, wikidataLookup } from './wikidata.js';

const demo = process.argv.includes('--demo');
const filename = resolve(process.env.TERMINOLOGY_DB ?? (demo ? 'data/demo.sqlite' : 'data/terminology.sqlite'));
const port = Number(process.env.PORT ?? 8000);
const host = process.env.HOST ?? '127.0.0.1';
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('PORT must be between 1 and 65535.');
const store = new Store(filename);
if (demo) seedDemo(store);
const editUrl = process.env.TERMINOLOGY_EDIT_URL ? new URL(process.env.TERMINOLOGY_EDIT_URL).origin : undefined;
const server = createApp(store, { demo, deploymentFile: resolve('deployed.json'), editUrl, wordnet: wordnetLookup(wordnetConfig()), wordnetSearch: wordnetSearch(wordnetConfig()),
  conceptClusters: ccLookup(ccConfig()), conceptClustersSearch: ccSearch(ccConfig()), wikidata: wikidataLookup(wikidataConfig()),
  access: requestAccessConfig(process.env, ['terminology-mcp', 'terminology-mcp.localdomain']),
  // Comma-separated origins for direct requests: the deploy-managed LAN ones, and any optional extras. Requests
  // through Cloudflare are served under their own hostname and need no entry.
  origins: [process.env.TERMINOLOGY_ORIGINS, process.env.TERMINOLOGY_PUBLIC_ORIGIN]
    .flatMap(list => list?.split(',').map(value => value.trim()).filter(Boolean) ?? []) });
server.on('error', error => { console.error(error.message); store.close(); process.exitCode = 1; });
server.listen(port, host, () => {
  console.log(`Terminology editor listening on ${host}:${port}`);
  console.log(`Database: ${filename}${demo ? ' (demo)' : ''}`);
});
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => server.close(() => { store.close(); process.exit(0); }));
}
