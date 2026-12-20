import { resolve } from 'node:path';
import { Store } from './store.js';
import { seedDemo } from './seed.js';
import { createApp } from './server.js';
import { publicPort } from './http-config.js';
import { requestAccessConfig } from './access.js';
import { wordnetConfig, wordnetLookup, wordnetSearch } from './wordnet.js';
import { ccConfig, ccLookup, ccSearch } from './concept-clusters.js';
import { wikidataConfig, wikidataLookup } from './wikidata.js';

const demo = process.argv.includes('--demo');
const filename = resolve(process.env.TERMINOLOGY_DB ?? (demo ? 'data/demo.sqlite' : 'data/terminology.sqlite'));
const port = Number(process.env.PORT ?? 8000);
const host = process.env.HOST ?? '127.0.0.1';
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('PORT must be between 1 and 65535.');
const readOnlyPort = publicPort(process.env.TERMINOLOGY_PUBLIC_PORT, port);
const store = new Store(filename);
if (demo) seedDemo(store);
const editUrl = process.env.TERMINOLOGY_EDIT_URL ? new URL(process.env.TERMINOLOGY_EDIT_URL).origin : undefined;
const options: Parameters<typeof createApp>[1] = { demo, deploymentFile: resolve('deployed.json'), editUrl, wordnet: wordnetLookup(wordnetConfig()), wordnetSearch: wordnetSearch(wordnetConfig()),
  conceptClusters: ccLookup(ccConfig()), conceptClustersSearch: ccSearch(ccConfig()), wikidata: wikidataLookup(wikidataConfig()),
  access: requestAccessConfig(process.env, ['terminology-mcp', 'terminology-mcp.localdomain']),
  // Comma-separated origins for direct requests: the deploy-managed LAN ones, and any optional extras. Requests
  // through Cloudflare are served under their own hostname and need no entry.
  origins: [process.env.TERMINOLOGY_ORIGINS, process.env.TERMINOLOGY_PUBLIC_ORIGIN]
    .flatMap(list => list?.split(',').map(value => value.trim()).filter(Boolean) ?? []) };
const server = createApp(store, options);
server.on('error', error => { console.error(error.message); store.close(); process.exitCode = 1; });
server.listen(port, host, () => {
  console.log(`Terminology editor listening on ${host}:${port}`);
  console.log(`Database: ${filename}${demo ? ' (demo)' : ''}`);
  // Only once the editor is up: if its port is taken the process must exit, not linger as a public site.
  publicServer?.listen(readOnlyPort!, host, () => console.log(`Read-only public pages on ${host}:${readOnlyPort}`));
});
// Visitors' own port, so a firewall can let the public tunnel reach this and nothing that can edit.
const publicServer = readOnlyPort === null ? null : createApp(store, { ...options, publicOnly: true });
// The editor keeps running without it: a busy public port shouldn't stop the owner from working.
publicServer?.on('error', error => console.error(`The read-only public port is unavailable: ${error.message}`));
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    const close = (listener: typeof server | null) => new Promise<void>(done => listener?.listening ? listener.close(() => done()) : done());
    void Promise.all([close(server), close(publicServer)]).then(() => { store.close(); process.exit(0); });
  });
}
