/**
 * A scoped mirror of Wikidata for the items terms link to. Links stay as stored Wikidata entity IRIs
 * (http://www.wikidata.org/entity/Q…); nothing here calls Wikidata while serving. A refresh (wikidata-refresh.ts)
 * reads the linked items, their developers' parent organisations, and newly discovered AI products from
 * query.wikidata.org, and replaces one named graph on the LAN Oxigraph server with them. The editor and get_term
 * read that graph to show a link's label and description, as they do for WordNet.
 *
 * The refresh also writes a report for the owner: linked items that were merged or deleted, changed labels,
 * descriptions, websites or developers, items discovered for the first time, and disagreements between Wikidata and
 * our own links (a system's homepage link against Wikidata's official website, its provider against Wikidata's
 * developer). Nothing in the report changes a term; the owner decides.
 */
import { Parser, type Quad } from 'n3';

export const WIKIDATA_ENTITY = 'http://www.wikidata.org/entity/';
export const WIKIDATA_SPARQL = 'https://query.wikidata.org/sparql';
export const DEFAULT_MIRROR_SPARQL = 'http://oxigraph.localdomain:7878';
export const DEFAULT_MIRROR_GRAPH = 'urn:wikidata:graph:mirror';
// Wikimedia asks automated clients for a descriptive User-Agent; this one names the tool, not its owner.
export const DEFAULT_USER_AGENT = 'terminology-mirror/0.1 (scoped Wikidata mirror)';

const WDT = 'http://www.wikidata.org/prop/direct/';
const RDFS_LABEL = 'http://www.w3.org/2000/01/rdf-schema#label';
const SCHEMA_DESCRIPTION = 'http://schema.org/description';
const SKOS_ALT = 'http://www.w3.org/2004/02/skos/core#altLabel';
const OWL_SAME_AS = 'http://www.w3.org/2002/07/owl#sameAs';
const ROLE = 'urn:terminology-mcp:wikidata:role';
const REFRESHED = 'http://purl.org/dc/terms/modified';
const XSD_DATETIME = 'http://www.w3.org/2001/XMLSchema#dateTime';
const MIRROR = 'urn:wikidata:mirror';

/** The Wikidata properties a mirror keeps, by our name for them. */
export const PROPS = {
  types: 'P31', developers: 'P178', manufacturers: 'P176', websites: 'P856', inception: 'P571',
  parents: 'P749', owners: 'P127',
} as const;

/**
 * Discovery finds items of these types (direct P31, checked 2026-11-25) whose developer is a provider we link, or a
 * subsidiary of one. Language models are left out: models come from models.dev.
 */
export const DISCOVERY_TYPES: Record<string, string> = {
  Q870780: 'chatbot', Q116961403: 'conversational AI', Q133284163: 'generative artificial intelligence chatbot',
  Q140456475: 'agent harness',
};

export type Role = 'linked' | 'discovered' | 'developer';
export type Facts = {
  qid: string; label?: string;
  /** Set when Wikidata has no English label and the label is its language-neutral one ("mul"), used for names. */
  labelLanguage?: 'mul';
  description?: string; aliases: string[]; types: string[]; developers: string[];
  websites: string[]; inception?: string; parents: string[]; sameAs?: string; roles: Role[];
};
export type Mirror = { refreshed?: string; items: Map<string, Facts> };

/** The Q-id of a Wikidata entity IRI, or of a wiki page URL (https://www.wikidata.org/wiki/Q…); null for anything else. */
export function qidOf(uri: string): string | null {
  const match = uri.match(/^https?:\/\/(?:www\.)?wikidata\.org\/(?:entity|wiki)\/(Q[1-9]\d{0,11})$/);
  return match ? match[1] : null;
}
const entity = (qid: string) => `${WIKIDATA_ENTITY}${qid}`;
const assertQid = (qid: string) => { if (!/^Q[1-9]\d{0,11}$/.test(qid)) throw new Error(`Not a Wikidata item id: ${qid}`); return qid; };
const assertGraph = (graph: string) => { if (/[<>\s"{}|^`\\]/.test(graph)) throw new Error('Unsafe graph name.'); return graph; };
const empty = (qid: string): Facts => ({ qid, aliases: [], types: [], developers: [], websites: [], parents: [], roles: [] });
const add = (list: string[], value: string) => { if (!list.includes(value)) list.push(value); };

/**
 * Folds mirror or Wikidata triples into facts per item. Text is English, except that a label or alias may be
 * Wikidata's language-neutral "mul" one, which many product names now have instead; an English label wins.
 */
export function factsFrom(quads: Quad[]): Mirror {
  const items = new Map<string, Facts>();
  let refreshed: string | undefined;
  const item = (iri: string) => {
    const qid = qidOf(iri);
    if (!qid) return null;
    if (!items.has(qid)) items.set(qid, empty(qid));
    return items.get(qid)!;
  };
  for (const q of quads) {
    if (q.predicate.value === REFRESHED && q.subject.termType === 'NamedNode' && !qidOf(q.subject.value)) { refreshed = q.object.value; continue; }
    const facts = item(q.subject.value);
    if (!facts) continue;
    const p = q.predicate.value, o = q.object, english = o.termType === 'Literal' && (!o.language || o.language === 'en');
    const neutral = o.termType === 'Literal' && o.language === 'mul';
    const target = o.termType === 'NamedNode' ? qidOf(o.value) : null;
    if (p === RDFS_LABEL && english) { facts.label = o.value; delete facts.labelLanguage; }
    else if (p === RDFS_LABEL && neutral && (facts.label === undefined || facts.labelLanguage)) { facts.label = o.value; facts.labelLanguage = 'mul'; }
    else if (p === SCHEMA_DESCRIPTION && english) facts.description = o.value;
    else if (p === SKOS_ALT && (english || neutral)) add(facts.aliases, o.value);
    else if (p === OWL_SAME_AS && target) facts.sameAs = target;
    else if (p === ROLE && ['linked', 'discovered', 'developer'].includes(o.value)) { if (!facts.roles.includes(o.value as Role)) facts.roles.push(o.value as Role); }
    else if (p === WDT + PROPS.types && target) add(facts.types, target);
    else if ((p === WDT + PROPS.developers || p === WDT + PROPS.manufacturers) && target) add(facts.developers, target);
    else if ((p === WDT + PROPS.parents || p === WDT + PROPS.owners) && target) add(facts.parents, target);
    else if (p === WDT + PROPS.websites && o.termType === 'NamedNode') add(facts.websites, o.value);
    else if (p === WDT + PROPS.inception && o.termType === 'Literal') facts.inception = o.value;
  }
  for (const facts of items.values()) { facts.aliases.sort(); facts.types.sort(); facts.developers.sort(); facts.websites.sort(); facts.parents.sort(); }
  return { refreshed, items };
}

/**
 * Parses N-Triples. Wikidata's query service escapes characters outside the Basic Multilingual Plane (an emoji in a
 * label, say) as UTF-16 surrogate pairs, \uD83C\uDF0C, which N-Triples doesn't allow; they are decoded first, and a
 * lone surrogate becomes U+FFFD.
 */
export function parseTriples(text: string): Quad[] {
  // An escaped backslash (\\) is matched first and kept, so text that merely reads "\uD83C" is left alone.
  const decoded = text.replace(/\\\\|\\u(d[89ab][0-9a-f]{2})\\u(d[c-f][0-9a-f]{2})|\\ud[89a-f][0-9a-f]{2}/gi,
    (match: string, high?: string, low?: string) => match === '\\\\' ? match
      : high && low ? String.fromCharCode(parseInt(high, 16), parseInt(low, 16)) : '\\uFFFD');
  return new Parser({ format: 'N-Triples' }).parse(decoded);
}

const literal = (value: string, suffix = '') => `${JSON.stringify(value)}${suffix}`;
/** The mirror graph as N-Triples: what factsFrom reads back. */
export function mirrorTriples(mirror: Mirror): string {
  const lines: string[] = [];
  for (const facts of [...mirror.items.values()].sort((a, b) => a.qid.localeCompare(b.qid))) {
    const s = `<${entity(facts.qid)}>`, wdt = (prop: string) => `<${WDT}${prop}>`;
    const line = (p: string, o: string) => lines.push(`${s} ${p} ${o} .`);
    if (facts.label !== undefined) line(`<${RDFS_LABEL}>`, literal(facts.label, `@${facts.labelLanguage ?? 'en'}`));
    if (facts.description !== undefined) line(`<${SCHEMA_DESCRIPTION}>`, literal(facts.description, '@en'));
    facts.aliases.forEach(alias => line(`<${SKOS_ALT}>`, literal(alias, '@en')));
    if (facts.sameAs) line(`<${OWL_SAME_AS}>`, `<${entity(facts.sameAs)}>`);
    facts.types.forEach(qid => line(wdt(PROPS.types), `<${entity(qid)}>`));
    facts.developers.forEach(qid => line(wdt(PROPS.developers), `<${entity(qid)}>`));
    facts.parents.forEach(qid => line(wdt(PROPS.parents), `<${entity(qid)}>`));
    facts.websites.forEach(url => { if (!/[<>"\s{}|^`\\]/.test(url)) line(wdt(PROPS.websites), `<${url}>`); });
    if (facts.inception) line(wdt(PROPS.inception), literal(facts.inception, `^^<${XSD_DATETIME}>`));
    facts.roles.forEach(role => line(`<${ROLE}>`, literal(role)));
  }
  if (mirror.refreshed) lines.push(`<${MIRROR}> <${REFRESHED}> ${literal(mirror.refreshed, `^^<${XSD_DATETIME}>`)} .`);
  return lines.join('\n') + '\n';
}

/** Wikidata facts for the given items, as a CONSTRUCT whose result factsFrom reads. UNIONs keep the rows from multiplying. */
export function factsQuery(qids: string[]) {
  const values = qids.map(qid => `wd:${assertQid(qid)}`).join(' ');
  const props = Object.values(PROPS).map(prop => `wdt:${prop}`).join(' ');
  return `PREFIX wd: <${WIKIDATA_ENTITY}>
PREFIX wdt: <${WDT}>
PREFIX rdfs: <http://www.w3.org/2000/01/rdf-schema#>
PREFIX schema: <http://schema.org/>
PREFIX skos: <http://www.w3.org/2004/02/skos/core#>
PREFIX owl: <http://www.w3.org/2002/07/owl#>
CONSTRUCT { ?item ?p ?o } WHERE {
  VALUES ?item { ${values} }
  { ?item rdfs:label ?o FILTER(LANG(?o) IN ("en", "mul")) BIND(rdfs:label AS ?p) }
  UNION { ?item schema:description ?o FILTER(LANG(?o) = "en") BIND(schema:description AS ?p) }
  UNION { ?item skos:altLabel ?o FILTER(LANG(?o) IN ("en", "mul")) BIND(skos:altLabel AS ?p) }
  UNION { ?item owl:sameAs ?o BIND(owl:sameAs AS ?p) }
  UNION { VALUES ?p { ${props} } ?item ?p ?o }
}`;
}

/** Items of the discovery types developed by one of the providers, or by a subsidiary or holding of one. */
export function discoveryQuery(providers: string[], types = Object.keys(DISCOVERY_TYPES)) {
  return `PREFIX wd: <${WIKIDATA_ENTITY}>
PREFIX wdt: <${WDT}>
SELECT DISTINCT ?item WHERE {
  VALUES ?provider { ${providers.map(qid => `wd:${assertQid(qid)}`).join(' ')} }
  VALUES ?type { ${types.map(qid => `wd:${assertQid(qid)}`).join(' ')} }
  ?item wdt:P31 ?type ; (wdt:P178|wdt:P176)/(wdt:P749|wdt:P127)? ?provider .
} LIMIT 1000`;
}

export const mirrorQuery = (graph: string) => `CONSTRUCT { ?s ?p ?o } WHERE { GRAPH <${assertGraph(graph)}> { ?s ?p ?o } }`;

/** One item's facts from the mirror graph, with its developers' labels. */
export function lookupQuery(qid: string, graph: string) {
  return `CONSTRUCT { ?s ?p ?o } WHERE { GRAPH <${assertGraph(graph)}> {
  { BIND(<${entity(assertQid(qid))}> AS ?s) ?s ?p ?o }
  UNION { <${entity(qid)}> <${WDT}${PROPS.developers}>|<${OWL_SAME_AS}> ?s . ?s <${RDFS_LABEL}> ?o BIND(<${RDFS_LABEL}> AS ?p) }
  UNION { BIND(<${MIRROR}> AS ?s) BIND(<${REFRESHED}> AS ?p) ?s ?p ?o }
} }`;
}

export type WikidataItem = {
  uri: string; found: boolean; qid?: string; label?: string; description?: string; websites?: string[];
  developers?: { qid: string; label?: string }[]; inception?: string;
  /** Wikidata merged the linked item into this one: relink the term. */
  redirectedTo?: { qid: string; label?: string };
  refreshed?: string;
};
export function itemFrom(uri: string, qid: string, mirror: Mirror): WikidataItem {
  const facts = mirror.items.get(qid);
  if (!facts || (!facts.label && !facts.sameAs && !facts.description)) return { uri, found: false, qid };
  const named = (id: string) => ({ qid: id, ...(mirror.items.get(id)?.label ? { label: mirror.items.get(id)!.label } : {}) });
  return { uri, found: true, qid, label: facts.label, description: facts.description, websites: facts.websites,
    developers: facts.developers.map(named), inception: facts.inception,
    ...(facts.sameAs ? { redirectedTo: named(facts.sameAs) } : {}), ...(mirror.refreshed ? { refreshed: mirror.refreshed } : {}) };
}

export type WikidataConfig = { baseUrl: string; graph: string; timeoutMs: number };
export type WikidataLookup = (uri: string) => Promise<WikidataItem | null>;

/** WIKIDATA_MIRROR_SPARQL=off turns lookups off; unset means the LAN server. WIKIDATA_MIRROR_GRAPH names the graph. */
export function wikidataConfig(env: NodeJS.ProcessEnv = process.env): WikidataConfig | null {
  const raw = env.WIKIDATA_MIRROR_SPARQL?.trim() ?? '';
  if (raw.toLowerCase() === 'off') return null;
  return { baseUrl: (raw || DEFAULT_MIRROR_SPARQL).replace(/\/+$/, ''),
    graph: env.WIKIDATA_MIRROR_GRAPH?.trim() || DEFAULT_MIRROR_GRAPH, timeoutMs: 3000 };
}

/**
 * A lookup in the mirror, cached for a few minutes per item (a refresh replaces the graph). Resolves null for a link
 * that isn't a Wikidata item, or when the mirror server can't answer, so the editor shows the bare link.
 */
export function wikidataLookup(config: WikidataConfig | null, fetchImpl: typeof fetch = fetch, ttlMs = 5 * 60_000, limit = 2000): WikidataLookup {
  const cache = new Map<string, { at: number; answer: Promise<WikidataItem | null> }>();
  return uri => {
    const qid = qidOf(uri);
    if (!config || !qid) return Promise.resolve(null);
    const cached = cache.get(qid);
    if (cached && Date.now() - cached.at < ttlMs) return cached.answer.then(item => item && { ...item, uri });
    const answer: Promise<WikidataItem | null> = (async () => {
      const response = await fetchImpl(`${config.baseUrl}/query`, {
        method: 'POST', body: new URLSearchParams({ query: lookupQuery(qid, config.graph) }),
        headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/n-triples' },
        signal: AbortSignal.timeout(config.timeoutMs),
      });
      if (!response.ok) throw new Error(`Wikidata mirror answered ${response.status}`);
      return itemFrom(uri, qid, factsFrom(parseTriples(await response.text())));
    })().catch(() => { if (cache.get(qid)?.answer === answer) cache.delete(qid); return null; });
    if (cache.size >= limit) cache.delete(cache.keys().next().value!);
    cache.set(qid, { at: Date.now(), answer });
    return answer;
  };
}

// ---- The refresh report ------------------------------------------------------------------------------------------

/** What a refresh needs to know about one term that links to Wikidata. */
export type LinkedTerm = {
  key: string; label: string; qid: string; match: string; homepages: string[];
  /** The Wikidata items of the term's broader terms (its provider), for the developer check. */
  providerQids?: string[];
};
export type Finding = { kind: string; term?: string; qid: string; message: string };
export type Report = {
  linked: number; discovered: number; findings: Finding[];
  /** Discovered items no term links to, new since the last refresh first. */
  candidates: { qid: string; label?: string; description?: string; isNew: boolean }[];
};

const host = (url: string) => { try { return new URL(url).hostname.toLowerCase().replace(/^www\./, ''); } catch { return null; } };
/** Two websites agree when one's host is the other's or a subdomain of it (claude.com and claude.ai don't). */
export function sameSite(a: string, b: string) {
  const x = host(a), y = host(b);
  return !!x && !!y && (x === y || x.endsWith('.' + y) || y.endsWith('.' + x));
}
const name = (facts: Facts | undefined, qid: string) => facts?.label ? `${facts.label} (${qid})` : qid;

/** Compares a fresh mirror with the previous one and with our terms. Pure, so it is tested without the network. */
export function buildReport(previous: Mirror, next: Mirror, terms: LinkedTerm[]): Report {
  const findings: Finding[] = [];
  const say = (kind: string, qid: string, message: string, term?: LinkedTerm) => findings.push({ kind, qid, message, ...(term ? { term: term.key } : {}) });
  for (const term of terms) {
    const now = next.items.get(term.qid), before = previous.items.get(term.qid);
    if (!now || (!now.label && !now.sameAs && !now.description)) { say('missing', term.qid, `${term.key} links to ${term.qid}, which Wikidata no longer has (deleted, or never existed).`, term); continue; }
    if (now.sameAs) { say('redirected', term.qid, `${term.key} links to ${term.qid}, which Wikidata merged into ${name(next.items.get(now.sameAs), now.sameAs)}. Relink the term.`, term); continue; }
    if (before) {
      if (before.label !== now.label) say('label', term.qid, `${term.key}: Wikidata's label changed from “${before.label ?? ''}” to “${now.label ?? ''}”.`, term);
      if (before.description !== now.description) say('description', term.qid, `${term.key}: the description changed from “${before.description ?? ''}” to “${now.description ?? ''}”.`, term);
      if (before.websites.join(' ') !== now.websites.join(' ')) say('website', term.qid, `${term.key}: the official website changed from ${before.websites.join(', ') || 'none'} to ${now.websites.join(', ') || 'none'}.`, term);
      if (before.developers.join(' ') !== now.developers.join(' ')) say('developer', term.qid, `${term.key}: the developer changed from ${before.developers.map(q => name(next.items.get(q) ?? previous.items.get(q), q)).join(', ') || 'none'} to ${now.developers.map(q => name(next.items.get(q), q)).join(', ') || 'none'}.`, term);
    }
    // Cross-checks against what we hold ourselves, which only exact matches claim.
    if (term.match !== 'exactMatch') continue;
    if (term.homepages.length && now.websites.length && !term.homepages.some(page => now.websites.some(site => sameSite(page, site))))
      say('website-mismatch', term.qid, `${term.key}: our homepage link (${term.homepages.join(', ')}) and Wikidata's official website (${now.websites.join(', ')}) disagree.`, term);
    if (term.providerQids?.length && now.developers.length) {
      const makers = new Set(now.developers.flatMap(qid => [qid, ...(next.items.get(qid)?.parents ?? [])]));
      if (!term.providerQids.some(qid => makers.has(qid)))
        say('developer-mismatch', term.qid, `${term.key}: Wikidata's developer (${now.developers.map(q => name(next.items.get(q), q)).join(', ')}) is not our provider ${term.providerQids.map(q => name(next.items.get(q), q)).join(' or ')}, nor a subsidiary of it.`, term);
    }
  }
  const linkedQids = new Set(terms.flatMap(term => [term.qid, next.items.get(term.qid)?.sameAs ?? term.qid]));
  const candidates = [...next.items.values()].filter(facts => facts.roles.includes('discovered') && !linkedQids.has(facts.qid))
    .map(facts => ({ qid: facts.qid, label: facts.label, description: facts.description, isNew: !previous.items.get(facts.qid)?.roles.includes('discovered') }))
    .sort((a, b) => Number(b.isNew) - Number(a.isNew) || (a.label ?? a.qid).localeCompare(b.label ?? b.qid));
  return { linked: terms.length, discovered: [...next.items.values()].filter(facts => facts.roles.includes('discovered')).length, findings, candidates };
}

export function reportText(report: Report, refreshed: string, applied: boolean): string {
  const lines = [`Wikidata mirror refresh, ${refreshed}${applied ? '' : ' (dry run: the mirror graph was not replaced)'}`,
    `${report.linked} linked item${report.linked === 1 ? '' : 's'}, ${report.discovered} discovered.`, ''];
  lines.push(report.findings.length ? 'To review:' : 'Nothing to review in the linked items.');
  for (const finding of report.findings) lines.push(`- [${finding.kind}] ${finding.message}`);
  const fresh = report.candidates.filter(candidate => candidate.isNew);
  lines.push('', fresh.length ? 'Newly discovered, linked by no term:' : `No newly discovered items (${report.candidates.length} known, linked by no term).`);
  for (const candidate of fresh) lines.push(`- ${candidate.label ?? '(no English label)'} (${candidate.qid})${candidate.description ? `: ${candidate.description}` : ''}`);
  return lines.join('\n');
}
