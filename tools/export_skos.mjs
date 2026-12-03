#!/usr/bin/env node
// Writes a scheme's SKOS Turtle, as the deployed server exports it, to a file other repositories can consume
// (id.linkcite.org lists such files as vocabulary sources in its vocabularies.json).
//
//   node tools/export_skos.mjs <scheme-id> <out.ttl> [--version-info 0.1] [--server http://host:8000]
//
// --version-info adds owl:versionInfo to the scheme, which the store does not model.
// The server defaults to TERMINOLOGY_URL, else the LAN deployment.
import { writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';

const { values, positionals } = parseArgs({ allowPositionals: true,
  options: { 'version-info': { type: 'string' }, server: { type: 'string' } } });
const [scheme, out] = positionals;
if (positionals.length !== 2) {
  console.error('Usage: node tools/export_skos.mjs <scheme-id> <out.ttl> [--version-info <v>] [--server <url>]');
  process.exit(1);
}
const server = (values.server ?? process.env.TERMINOLOGY_URL ?? 'http://terminology-mcp.localdomain:8000').replace(/\/+$/, '');
const res = await fetch(`${server}/api/schemes/${encodeURIComponent(scheme)}/skos`);
if (!res.ok) { console.error(`${res.status} ${res.statusText}: ${await res.text()}`); process.exit(1); }
let ttl = await res.text();
const subject = ttl.match(/^<([^>]+)> a skos:ConceptScheme/m)?.[1];
if (!subject) { console.error('The export has no skos:ConceptScheme.'); process.exit(1); }
if (values['version-info'] !== undefined)
  ttl += `\n<${subject}> <http://www.w3.org/2002/07/owl#versionInfo> ${JSON.stringify(values['version-info'])}.\n`;
writeFileSync(out, ttl);
console.log(`Wrote ${out}: scheme ${subject}${res.headers.get('x-terminology-version') ? ` at version ${res.headers.get('x-terminology-version')}` : ''}`);
