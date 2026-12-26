# Debian LXC deployment over SSH

SSH is used to install and update the application. The deployed editor is
accessible directly on the LAN at `http://terminology-mcp.localdomain:8000`
(or the configured deployment hostname), without an SSH tunnel. Cloudflare
routing is not modified.

The target needs Debian systemd, tar, an x86-64 CPU, and network access to Debian
package repositories and npm. Use root or a sudo-capable SSH account. The first
provisioning step installs prerequisites and a checksum-verified official
Node.js 22 runtime under `/opt/terminology-mcp/runtimes/`. Run deployment from a
machine with the repository, Git, Node.js 22+, Python 3.12+, and Paramiko
(`python3-paramiko` on Debian). PR selection and GitHub status also require
the authenticated GitHub CLI (`gh auth login`) and access to `origin`.

Configure local, ignored `.env` entries:

```dotenv
LAN_DEPLOY_SERVER=host-or-ip
LAN_DEPLOY_USER=authoring
LAN_DEPLOY_PASSWORD="your password"
```

`ssh://host:port` and `host:port` are supported too. First inspect the host:

```sh
python3 tools/deploy.py --inspect
```

For a fresh host, provision and deploy from the current **Git commit**:

```sh
python3 tools/deploy.py --provision
```

For subsequent deployments with the runtime already present:

```sh
python3 tools/deploy.py
```

Administer schemes on the server with `terminology-admin`, which each
deployment installs in `/usr/local/bin`. It runs the compiled CLI with the
deployment's own Node.js runtime, as the `terminology-mcp` service account
(through `sudo` when needed), against the production database:

```sh
terminology-admin delete my-scheme
terminology-admin rename my-scheme "New name"
terminology-admin construction my-scheme on
terminology-admin published my-scheme on
terminology-admin rebase my-scheme --scheme-iri https://id.example.org/v/scheme \
  --term-iri 'https://id.example.org/v/{slug}' --set-iri 'https://id.example.org/v/collections/{slug}'
```

These commands preview changes. Append `--yes` to apply. Rename changes the
display name and preserves the scheme ID. Construction `on` lets agents edit the
scheme over MCP, and `off` stops them (see
[schemes under construction](mcp.md#schemes-under-construction)). Published `on`
makes a scheme's addresses permanent (see [published schemes](#published-schemes)). Rebase gives a scheme, its terms and
its collections new IRIs (`{slug}` is each term's or collection's slug) without
changing their ids; each term keeps its former IRI as an alias, so it still
resolves. Subscribers see a `scheme-changed` change and one `updated` change
whose snapshots carry the new `sourceUri`s, neither marked breaking.

Rebase once per scheme. The scheme remembers the two patterns, so afterwards
each term gets its address when it becomes active (added as active, confirmed,
or split from an active term), and each collection when it is created:

- A provisional term has no address yet, and rebase leaves it without one, so
  its slug can still be corrected before you confirm it.
- One address never identifies two things. One already in use is refused with
  a 409, so choose another slug. In a scheme whose slugs are unique only among
  siblings, that includes two terms with the same slug under different parents.
- Changing a slug later doesn't change the address by itself. Running rebase
  again with the same patterns moves any term or collection whose slug has
  changed since. With new patterns it moves everything, and later terms follow
  the new ones.

Addresses stay provisional until the vocabulary is formally published at
version 1.0 or later ([id-linkcite's rules for
IRIs](https://github.com/jmajerus/id-linkcite#rules-for-iris)): until then you
can rename, rebase, merge or delete as the vocabulary develops, and the
addresses of a deleted scheme can be used again. From 1.0 on, every published
address must keep its meaning: mark the scheme
[published](#published-schemes), so the store enforces that.

A scheme rebased before this was added has no patterns yet: run the same
command once more to record them.

`node tools/export_skos.mjs <scheme> <out.ttl> [--version-info 0.1] [--append extra.ttl]`
writes a scheme's Turtle, from the LAN deployment's REST export, for another
repository to consume. `--append` adds hand-written statements the store doesn't
model, such as `vocabularies/iasp-extra.ttl`'s notation datatype.

Don't run `npm run scheme:delete` with the system `node`: better-sqlite3 is
built for the deployment's runtime, and another Node.js version can crash on
loading it with only "Segmentation fault". The wrapper is equivalent to:

```sh
sudo -u terminology-mcp /opt/terminology-mcp/runtime/bin/node /opt/terminology-mcp/current/dist/cli.js delete my-scheme --db /var/lib/terminology-mcp/terminology.sqlite
```

The npm shortcuts work with the runtime first on `PATH`:

```sh
sudo -u terminology-mcp env PATH=/opt/terminology-mcp/runtime/bin:/usr/local/bin:/usr/bin:/bin npm --prefix /opt/terminology-mcp/current run scheme:delete -- my-scheme --db /var/lib/terminology-mcp/terminology.sqlite
```

Append `--yes` to apply. `scheme:rename` uses the same invocation followed by
the scheme ID and quoted new name. No installation of `tsx` is needed.
The CLI recognizes deployed releases by their `deployed.json` record and defaults
to `/var/lib/terminology-mcp/terminology.sqlite`; `--db` and `TERMINOLOGY_DB`
override that default. Shell sessions do not inherit the systemd service’s
environment or database permissions.

### Published schemes

A scheme's `published` setting makes its addresses permanent. It is off for
every new and imported scheme. Turn it on for version 1.0, before exporting
that release:

1. If any slug has changed since the last rebase, run rebase once more. After
   publishing, those addresses can no longer follow their slugs.
2. Run `terminology-admin published my-scheme on --yes`, or choose
   **Scheme settings → Addresses** in the editor on its Cloudflare Access
   hostname. It is refused until the scheme has address patterns, and all its
   active terms and collections have addresses.
3. Export with `--version-info 1.0`. The store doesn't record the version, so
   it can't check that you did step 2.

While it is on:

- Rebasing the scheme, deleting it, or deleting one of its collections is
  refused with a 409. Terms are never deleted, only retired, so every address
  stays with what it was given to, and no new term, collection or scheme can
  take it.
- Everything else works as before. Terms can be added, renamed, moved, merged,
  split and retired, and new ones get their addresses as usual. Those are
  permanent from the start, so check a slug before confirming its term.
- The editor marks the scheme **PUBLISHED**.

Only a signed-in editor or the server's command line changes the setting; a LAN
request gets a 403. Turning it off is meant for a mistake. The changelog records
it, but nothing then protects the addresses already released. An export doesn't
carry the setting.

## VS Code deployment controls

Install this workspace's recommended **Task Buttons**
(`spencerwmiles.vscode-task-buttons`) and **Status Probe**
(`jmajerus.status-probe`) extensions, as in corpus-mcp and quote-mcp.
The **Deploy Terminology** status-bar menu offers:

- **Redeploy current branch**: follow the latest head of the PR or branch
  recorded on the server, regardless of the local checkout.
- **Switch to main**: deploy the latest `origin/main`.
- **Switch to a pull request…**: enter an open, same-repository PR number.
- **Deploy checked-out commit**: deploy committed `HEAD`.
- **Deploy checked-out commit without tests**: skip local validation tests;
  the remote build and health checks still run.

These actions are also available through **Tasks: Run Task**. The adjacent
status item opens the LAN editor when clicked. Its tooltip shows the running
branch/PR, commit, deployment time, and vocabulary counts. It refreshes every
five minutes and after a deployment task, with a spinner while the task runs.
`↓N` indicates commits available to deploy; merged/closed PRs prompt switching
to main. Unavailable GitHub information or diverged history produces a warning
instead of claiming that the deployment is current. Status checks read remote
refs without fetching or changing the checkout.

Equivalent commands:

```sh
npm run deploy -- --pr 4
npm run deploy -- --main
npm run deploy -- --current
npm run deploy
npm run deploy -- --skip-tests
npm run status
```

PR selection rejects closed/merged and fork PRs, then verifies the fetched
commit against GitHub's PR head. Fetching uses a temporary private ref and
preserves the working tree and `FETCH_HEAD`. By default, the selected commit
is tested in an isolated temporary directory (`npm ci`, build, unit/API/status
tests, and deployment tests when provided). Uncommitted files are excluded.
The selected source must include both `deploy/terminology-mcp.service` and
`deploy/install.sh`; a revision missing either is rejected before deployment,
even with `--skip-tests`. Merge the deployment controls before using
**Switch to main** if main predates them.

Status uses `http://<LAN_DEPLOY_SERVER hostname>:8000`. Set
`TERMINOLOGY_STATUS_URL` in `.env` to override it (HTTP(S), no embedded
credentials). For releases predating `/health`, it reads `/api/state` and
uses SSH to read the deployment record. A host without a record needs one
deployment with these tools before **Redeploy current branch** can follow it.

## Release activation and recovery

The script packages an allowlist of application files from the selected commit, builds on
the target, removes development dependencies, and installs the systemd unit
from that commit's `deploy/terminology-mcp.service`. The installer is also read
from that exact commit, so another checkout or uncommitted installer edits
cannot change the cutover or recovery behavior. Local credentials, Cloudflare tokens,
databases, demos, and test artifacts are not uploaded. Deployment passwords
are passed to SSH/sudo in process memory, not written into the service or
archive. SSH host keys are remembered under ignored `data/deploy/known_hosts`.

Release directories live under `/opt/terminology-mcp/releases/`, with
`/opt/terminology-mcp/current` pointing to the running release. The service runs
as the dedicated `terminology-mcp` account. Application code is readable and
directories are traversable by the `authoring` login, matching corpus-mcp and
quote-mcp; use `cd /opt/terminology-mcp/current` to inspect the running version
without finding its timestamped release directory or becoming root.
The release's `rollback` directory remains root-only, and runtime data and
environment settings retain their separate restricted permissions.
Persistent SQLite data lives at
`/var/lib/terminology-mcp/terminology.sqlite`; the first deployment starts empty.
Subsequent deployments stop the service before making a database-directory
backup. Earlier release directories and backups are retained.

A host lock prevents overlapping deployments. After switching releases, the
installer checks the LAN API and verifies that systemd's process is running
from the selected release directory. Only then does it publish the record at
`/var/lib/terminology-mcp/deployed.json`. Each release also contains its own
record; `/health` returns that running release's identity and counts without
vocabulary contents. Records contain only branch, commit, optional PR number,
timestamp, release identifier, and whether the source was local.

The service listens on `0.0.0.0:8000`. `/etc/terminology-mcp/env`
contains the allowed browser origins for the full hostname, short hostname,
and SSH connection's LAN IP. The application rejects other Host headers and
cross-origin writes. The printed editor URL can be opened directly from the LAN.
Direct LAN access remains available.

Cloudflare decides who reaches the server through its public hostnames, and
the server decides what each one may do:

- **Routing** (tunnel routes, DNS) and **sign-in** (Access applications,
  Managed OAuth) are configured in Cloudflare only.
- **Hostnames:** a request through Cloudflare is served under the hostname
  it arrived on, as HTTPS. Adding a public hostname needs no change here.
- **Access settings:** the server needs only `ACCESS_TEAM_DOMAIN` (your Zero
  Trust login domain, `https://<name>.cloudflareaccess.com`), to check that a
  sign-in came from your Access account. See [MCP access](mcp.md).
- **Requests with an Access assertion** are signed in; writes, `/mcp` and
  subscriber routes need one.
- **Requests through Cloudflare with no assertion** got in because an
  Access Bypass policy let them. They are read-only visitors.

### Public read-only

Visitors have a port of their own, 8001, as in the sibling services. It serves
the same pages and data, but everyone on it is a read-only visitor: it ignores
Access assertions and has no LAN exception, so nothing that reaches only this
port can edit, whatever headers it sends. `TERMINOLOGY_PUBLIC_PORT` in the env
file changes the port; `off` closes it.

Give visitors a hostname of their own, routed to that port. Leave the owner's
hostname, with MCP and its Managed OAuth, as it is: that's where you edit, as
with the sibling apps.

| Hostname | Tunnel route | Access | Used for |
| --- | --- | --- | --- |
| `vocabulary.majerus.us` | `http://terminology-mcp.localdomain:8001` | None | Reading, by anyone |
| `terminology-mcp.majerus.us` | `http://terminology-mcp.localdomain:8000` | Owner only | Editing and MCP |

1. Check `http://terminology-mcp.localdomain:8001/` on the LAN.
2. Add the visitors' hostname as a public hostname on the tunnel, routed to
   port 8001. Don't redirect it to the owner's hostname: a redirect sends
   visitors to its login.
3. No Access application should ask visitors to sign in. If a wildcard
   application covers the hostname, add one for the hostname itself with a
   **Bypass** policy for **Everyone**.
4. If the public tunnel has a connector of its own, let it reach port 8001 and
   block it from port 8000. Port 8000 trusts direct requests from private
   addresses, so a connector that can reach it could edit without signing in.
5. Check with `curl -s https://vocabulary.majerus.us/api/viewer`, which
   should answer `{"canEdit":false,"via":"public"}`.

Optionally, set `TERMINOLOGY_EDIT_URL=https://terminology-mcp.majerus.us` in
the env file. Visitors' top bar then shows **Sign in to edit**, which opens
the same page, including the selected term, on the editing hostname.
Without it they see only a **Read-only** badge.

What visitors get:

- **Reads:** every page and every `GET` read, including SKOS export and
  pinned historical reads.
- **Email addresses** in JSON responses and SKOS exports, such as proposers
  and change authors, read "an editor" ("redacted" inside an exported IRI).
- **Refused with 401:**
  - writes: every non-`GET` request, including import and operation
    previews, so a visitor can't make the server fetch a SPARQL endpoint;
  - `/mcp`;
  - `/api/subscribers`.
- **Editor pages** grey out their editing controls in place, with a tooltip,
  and make fields read-only.

What protects editing:

- **A separate port.** Port 8001 refuses every write, whoever asks.
- **No sign-in on the visitors' hostname.** If it's routed to port 8000
  instead, Access forwards no assertion under a Bypass, and the server doesn't treat the `CF_Authorization`
  cookie as one.
- **Assertions:** a request that carries an assertion must have a valid one,
  or it is refused with 403.
- **Cross-site writes** are refused: a write's `Origin` must match the
  hostname it arrived on.
- **Audiences:** the token's audience isn't checked, so every Access
  application in your account must admit only you. An application that let
  other people sign in would give them editing here too.
- **If an Access application were deleted** or misconfigured, its hostname
  would become readable by anyone, as `vocabulary.majerus.us` already is.
  It would not become writable.
- **LAN:** direct LAN requests need a configured hostname, as before, so a
  page elsewhere can't use DNS rebinding to reach the server.

All three sibling services use `/etc/<service>/env`: `/etc/quote-mcp/env`,
`/etc/corpus-mcp/env`, and `/etc/terminology-mcp/env`. Development checkouts
continue to use `.env` at the repository root. Server files stay outside
release directories so application deployments preserve their settings.
Edit Terminology's settings with `sudoedit /etc/terminology-mcp/env`, then
run `sudo systemctl restart terminology-mcp`.

Deployments migrate Terminology's former `environment` file automatically,
preserving its settings except for the deploy-managed allowed origins. The
original is retained in the release's root-only rollback directory; the old
live filename is removed after a healthy activation. Failed activation
restores the original files and unit. If both live filenames exist and differ,
deployment stops before cutover so settings cannot be silently discarded.

Local development still defaults to loopback. For a manual LAN launch, set
`HOST=0.0.0.0` and `TERMINOLOGY_ORIGINS` to a comma-separated list of exact HTTP(S)
origins, including port (for example `http://terminology-mcp:8000`). Configured
HTTPS origins also work behind a separately configured trusted reverse proxy;
the application uses the configured scheme and does not trust forwarded headers.

Operational commands on the target:

```sh
sudo systemctl status terminology-mcp
sudo journalctl -u terminology-mcp -n 100 --no-pager
sudo systemctl restart terminology-mcp
```

If activation or its health check fails, the installer restores the previous
release symlink, systemd unit, and environment, then restarts it. A failed first
deployment stops and disables the service, removes the failed release symlink,
and restores any pre-existing unit/environment (or removes newly created ones).
The database and failed release remain available for inspection. Inspect the journal before retrying.
The live database is never automatically replaced: migrations may require
manual recovery from the retained backup, including SQLite sidecar files.
Older releases are not removed automatically.

Check the deployment tools locally with `npm run test:deploy` and `npm test`.
