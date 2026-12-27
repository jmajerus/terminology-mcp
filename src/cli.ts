import { accessSync, constants, existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { Store } from './store.js';

const usage = `Usage: node dist/cli.js delete <scheme-id> [--db <file>] [--yes]
       node dist/cli.js rename <scheme-id> "New name" [--db <file>] [--yes]
       node dist/cli.js construction <scheme-id> on|off [--db <file>] [--yes]
       node dist/cli.js published <scheme-id> on|off [--db <file>] [--yes]
       node dist/cli.js rebase <scheme-id> --scheme-iri <iri> --term-iri <template> --set-iri <template> [--db <file>] [--yes]

Previews deletion of a scheme, its terms and concept sets. Pass --yes to apply.
Renames change the display name and preserve the scheme ID.
Construction on lets agents edit the scheme over MCP; off, they may only propose terms.
Published on makes the addresses of a vocabulary at version 1.0 or later permanent: rebasing or deleting
the scheme, or deleting its collections, is refused until it is off. Rebase first, so everything has an address.
Rebase moves a scheme, its terms and its collections to new IRIs in place; {slug} in a template
is each term's or collection's slug. Ids are kept, and each term keeps its former IRI as an alias.
The scheme remembers the templates, so later terms get their IRIs when confirmed, and collections when created.
  e.g. rebase iasp --scheme-iri https://id.linkcite.org/iasp/scheme
       --term-iri 'https://id.linkcite.org/iasp/{slug}' --set-iri 'https://id.linkcite.org/iasp/collections/{slug}'
Every command previews by default; pass --yes to apply.
History is retained; deleted schemes may be imported again using the same ID.
Database: --db or TERMINOLOGY_DB overrides the default.
Default: /var/lib/terminology-mcp/terminology.sqlite in deployed releases;
         data/terminology.sqlite in local checkouts.
Run on the machine hosting the database.`;

try {
  const { values, positionals } = parseArgs({ allowPositionals: true,
    options: { db: { type: 'string' }, yes: { type: 'boolean' }, help: { type: 'boolean' },
      'scheme-iri': { type: 'string' }, 'term-iri': { type: 'string' }, 'set-iri': { type: 'string' } } });
  if (values.help) console.log(usage);
  else {
    const [command, id, label] = positionals;
    if (!((command === 'delete' && positionals.length === 2) || (command === 'rename' && positionals.length === 3)
        || (['construction', 'published'].includes(command) && positionals.length === 3 && ['on', 'off'].includes(label))
        || (command === 'rebase' && positionals.length === 2 && values['scheme-iri'] && values['term-iri'] && values['set-iri'])))
      throw new Error(usage);
    const appDirectory = resolve(dirname(fileURLToPath(import.meta.url)), '..');
    const deployed = existsSync(resolve(appDirectory, 'deployed.json'));
    const filename = resolve(values.db ?? process.env.TERMINOLOGY_DB
      ?? (deployed ? '/var/lib/terminology-mcp/terminology.sqlite' : 'data/terminology.sqlite'));
    try { accessSync(filename, constants.R_OK | constants.W_OK); }
    catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'EACCES' || code === 'EPERM')
        throw new Error(`Cannot access database: ${filename}. On the deployed server, run as the terminology-mcp service account (sudo -u terminology-mcp).`);
      if (code === 'ENOENT') throw new Error(`Database does not exist: ${filename}`);
      throw error;
    }
    const store = new Store(filename);
    try {
      const version = store.version;
      const apply = () => {
        if (command === 'delete') return store.deleteScheme(id, version);
        if (command === 'rebase') return store.rebaseScheme(id, { schemeIri: values['scheme-iri'], termIri: values['term-iri'],
          setIri: values['set-iri'], expectedVersion: version });
        const scheme = store.updateScheme(id, { ...(command === 'construction' ? { underConstruction: label === 'on' }
          : command === 'published' ? { published: label === 'on' } : { label }), expectedVersion: version });
        return { version: store.version, scheme };
      };
      const result = values.yes ? apply() : store.preview(apply);
      console.log(JSON.stringify({ applied: !!values.yes, database: filename, ...result }, null, 2));
      if (!values.yes) console.log(`Preview only. Pass --yes to apply the ${command === 'delete' ? 'deletion' : ['construction', 'published'].includes(command) ? 'setting' : command}.`);
    } finally { store.close(); }
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
