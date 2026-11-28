/**
 * Refreshes the scoped Wikidata mirror (see wikidata.ts and docs/wikidata.md).
 *
 *   npm run wikidata:refresh                 # dry run: report only
 *   npm run wikidata:refresh -- --apply      # also replace the mirror graph
 *
 * Options: --terminology <url> (default TERMINOLOGY_URL or the LAN editor), --discover <scheme> (repeatable; default
 * generative-systems), --mirror <Oxigraph base URL>, --graph <IRI>, --json <file> to keep the report as JSON.
 */
import { writeFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import {
  DEFAULT_MIRROR_GRAPH, DEFAULT_MIRROR_SPARQL, DEFAULT_USER_AGENT, WIKIDATA_SPARQL, buildReport, discoveryQuery, factsFrom,
  factsQuery, mirrorQuery, mirrorTriples, parseTriples, qidOf, reportText, type Facts, type LinkedTerm, type Mirror, type Role,
} from './wikidata.js';

type StateTerm = { id: string; scheme: string; slug: string; label: string; status: string; depth: number; broader: string[];
  links: { uri: string; match: string }[] };
const MAPPINGS = ['exactMatch', 'closeMatch', 'broadMatch', 'narrowMatch', 'relatedMatch'];
const BATCH = 100;
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

/**
 * Every Wikidata link on an active term (one entry per term and item), and the providers discovery starts from.
 * Provisional terms are left out until the owner confirms them, so an unreviewed proposal can't steer the mirror.
 */
export function linkedTerms(terms: StateTerm[], discover: string[]) {
  const byId = new Map(terms.map(term => [term.id, term]));
  const wikidataLinks = (term: StateTerm, matches = MAPPINGS) => term.links.filter(link => matches.includes(link.match) && qidOf(link.uri));
  const linked: LinkedTerm[] = [], providers = new Set<string>();
  for (const term of terms) {
    if (term.status !== 'active') continue;
    const parents = term.broader.map(id => byId.get(id)).filter((parent): parent is StateTerm => parent?.status === 'active');
    const providerQids = discover.includes(term.scheme) && term.depth > 0
      ? [...new Set(parents.flatMap(parent => wikidataLinks(parent, ['exactMatch', 'closeMatch']).map(link => qidOf(link.uri)!)))].sort() : [];
    const homepages = term.links.filter(other => other.match === 'homepage').map(other => other.uri);
    // One entry per item, under its strongest mapping (MAPPINGS runs strongest first), so a related match listed
    // before an exact one to the same item doesn't hide the exact one from discovery or the cross-checks.
    const seen = new Set<string>();
    const strongestFirst = wikidataLinks(term).sort((a, b) => MAPPINGS.indexOf(a.match) - MAPPINGS.indexOf(b.match));
    for (const link of strongestFirst) {
      const qid = qidOf(link.uri)!;
      if (seen.has(qid)) continue;
      seen.add(qid);
      linked.push({ key: `${term.scheme}:${term.slug}`, label: term.label, qid, match: link.match, homepages, ...(providerQids.length ? { providerQids } : {}) });
      if (discover.includes(term.scheme) && term.depth === 0 && ['exactMatch', 'closeMatch'].includes(link.match)) providers.add(qid);
    }
  }
  return { linked, providers: [...providers].sort() };
}

async function wikidata(query: string, accept: string, userAgent: string): Promise<string> {
  for (let attempt = 0; ; attempt++) {
    const response = await fetch(WIKIDATA_SPARQL, { method: 'POST', body: new URLSearchParams({ query }),
      headers: { 'content-type': 'application/x-www-form-urlencoded', accept, 'user-agent': userAgent }, signal: AbortSignal.timeout(60_000) });
    if (response.ok) return response.text();
    await response.body?.cancel();
    if ((response.status === 429 || response.status >= 500) && attempt < 3) {
      await sleep(Math.min(120, Number(response.headers.get('retry-after')) || 10 * (attempt + 1)) * 1000); continue;
    }
    throw new Error(`Wikidata's query service answered ${response.status}.`);
  }
}

/**
 * Fetches and parses, fetching again when the answer can't be parsed. The query service sometimes sends a cut-off
 * body with a 200 status (seen 2026-11-28: an N-Triples line ending mid-IRI), which a second request answers whole.
 */
export async function parsedAnswer<T>(fetchText: () => Promise<string>, parse: (text: string) => T, attempts = 3,
  wait = (attempt: number) => sleep(5000 * attempt)): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    const text = await fetchText();
    try { return parse(text); }
    catch (error) {
      if (attempt >= attempts) throw new Error(`Wikidata's answer could not be read after ${attempts} tries: ${error instanceof Error ? error.message : error}`);
      await wait(attempt);
    }
  }
}

async function facts(qids: string[], userAgent: string): Promise<Map<string, Facts>> {
  const found = new Map<string, Facts>();
  for (let i = 0; i < qids.length; i += BATCH) {
    if (i) await sleep(1000);
    const query = factsQuery(qids.slice(i, i + BATCH));
    const batch = await parsedAnswer(() => wikidata(query, 'application/n-triples', userAgent), text => factsFrom(parseTriples(text)));
    batch.items.forEach((value, key) => found.set(key, value));
  }
  return found;
}

async function main() {
  const { values } = parseArgs({ options: {
    terminology: { type: 'string' }, discover: { type: 'string', multiple: true }, mirror: { type: 'string' },
    graph: { type: 'string' }, json: { type: 'string' }, apply: { type: 'boolean', default: false },
  } });
  const terminology = (values.terminology ?? process.env.TERMINOLOGY_URL ?? 'http://terminology-mcp.localdomain:8000').replace(/\/+$/, '');
  const mirrorUrl = (values.mirror ?? process.env.WIKIDATA_MIRROR_SPARQL ?? DEFAULT_MIRROR_SPARQL).replace(/\/+$/, '');
  const graph = values.graph ?? process.env.WIKIDATA_MIRROR_GRAPH ?? DEFAULT_MIRROR_GRAPH;
  const userAgent = process.env.WIKIDATA_USER_AGENT || DEFAULT_USER_AGENT;
  const discover = values.discover?.length ? values.discover : ['generative-systems'];

  const stateResponse = await fetch(`${terminology}/api/state`, { signal: AbortSignal.timeout(30_000) });
  if (!stateResponse.ok) throw new Error(`The terminology server answered ${stateResponse.status} for its state.`);
  const { linked, providers } = linkedTerms(((await stateResponse.json()) as { terms: StateTerm[] }).terms, discover);

  const previousResponse = await fetch(`${mirrorUrl}/query`, { method: 'POST', body: new URLSearchParams({ query: mirrorQuery(graph) }),
    headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/n-triples' }, signal: AbortSignal.timeout(30_000) });
  if (!previousResponse.ok) throw new Error(`The mirror server answered ${previousResponse.status}.`);
  const previous = factsFrom(parseTriples(await previousResponse.text()));

  const roles = new Map<string, Set<Role>>();
  const mark = (qid: string, role: Role) => roles.set(qid, (roles.get(qid) ?? new Set()).add(role));
  linked.forEach(term => mark(term.qid, 'linked'));
  if (providers.length) {
    const rows = await parsedAnswer(() => wikidata(discoveryQuery(providers), 'application/sparql-results+json', userAgent), JSON.parse) as
      { results: { bindings: { item: { value: string } }[] } };
    rows.results.bindings.forEach(row => { const qid = qidOf(row.item.value); if (qid) mark(qid, 'discovered'); });
    await sleep(1000);
  }
  const items = await facts([...roles.keys()], userAgent);
  // Merge targets and developers get their labels and parent organisations too, for the report and the developer check.
  const more = [...new Set([...items.values()].flatMap(f => [...(f.sameAs ? [f.sameAs] : []), ...f.developers]))].filter(qid => !items.has(qid));
  [...items.values()].forEach(f => f.developers.forEach(qid => mark(qid, 'developer')));
  if (more.length) { await sleep(1000); (await facts(more, userAgent)).forEach((value, key) => items.set(key, value)); }
  for (const qid of roles.keys()) if (!items.has(qid)) items.set(qid, { qid, aliases: [], types: [], developers: [], websites: [], parents: [], roles: [] });
  items.forEach((value, qid) => { value.roles = [...(roles.get(qid) ?? [])].sort(); });

  const refreshed = new Date().toISOString();
  const next: Mirror = { refreshed, items };
  const report = buildReport(previous, next, linked);
  if (values.apply) {
    const put = await fetch(`${mirrorUrl}/store?graph=${encodeURIComponent(graph)}`, { method: 'PUT', body: mirrorTriples(next),
      headers: { 'content-type': 'application/n-triples' }, signal: AbortSignal.timeout(30_000) });
    if (!put.ok) throw new Error(`The mirror server refused the new graph (${put.status}).`);
  }
  console.log(reportText(report, refreshed, values.apply));
  if (values.json) await writeFile(values.json, JSON.stringify({ refreshed, applied: values.apply, graph, report }, null, 2) + '\n');
}

if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith('wikidata-refresh.js')) {
  main().catch(error => { console.error(error instanceof Error ? error.message : error); process.exitCode = 1; });
}
