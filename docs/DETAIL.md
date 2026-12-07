# dsh-serve

Publishes pages and static web builds under `/static-serve/`, the folder Caddy
serves in front of dsh behind the same password, without ever granting the
session Full access.

## Why a plugin

The served folder (dsh-box points at it with `$DSH_STATIC_SERVE_DIR`, default
`/data/static-serve`) lives
outside every session workspace, so under Workspace Write the session's own
`bash`, `write` and `edit` cannot touch it: publishing would require Full
access. Plugin Host code runs outside the sandbox enforcement points, so these
tools perform the one narrow operation — placing or removing a symlink in that
folder — while the tool itself is the boundary that decides what is allowed.

## Tools

- **`static_serve_link`** — creates a served symlink. `name` is one URL
  segment (`/static-serve/<name>/`); `target` is an absolute path, a `~` path,
  or a path relative to the calling session's workspace, and must exist. The
  stored link is served-folder-relative (`../../workspace/…`), so it survives
  host path changes. `replace: true` re-points an existing symlink atomically.
  Unless `check: false`, the result carries an unauthenticated HTTP probe:
  `401` means Caddy routes the path behind the gate; `404` means it is not
  being served. Plain links never need a restart.
- **`static_serve_unlink`** — removes a served symlink. Only symlinks are ever
  removed; real files and folders are refused. Dangling links still inside the
  session's roots can be cleaned up.
- **`static_serve_list`** — lists the served folder with each entry's kind, raw
  target, whether the target exists, and whether it resolves inside this
  session's roots. Reading works in every permission mode, Read Only included.

## Security model

A link — created, re-pointed or deleted — is accepted only when its target
resolves **inside the directories the calling session may actually write**: the
session's immutable workspace plus the extra roots its sandbox policy grants.
The check is lexical first, then physical: a target that lexically sits inside
the workspace but walks out of it through a symlink chain is refused, so a
served URL can never publish bytes the session had no write access to. A
session can neither publish another workspace's content nor un-publish it.

In addition:

- the session's sandbox mode must not be `read-only` — Workspace Write is the
  regime this plugin serves, and Full access is never required;
- link names are single URL segments and are never allowed to end in
  `.spa.caddy`: Caddy imports that pattern from the served folder as
  configuration at startup, and a published link must not become part of the
  gate's config;
- the tools never follow an unverified link and never write anything other than
  the symlink itself (and its atomic temporary during `replace`).

## Configuration

- `root` — served folder where the symlinks are placed. The card pre-fills the
  server default resolved at load: the deployment's own
  `$DSH_STATIC_SERVE_DIR` (dsh-box exports it to `/data/static-serve`), else
  the generic `/srv/static-serve`; clearing the field restores that fallback
  chain. Editable from the plugin card, takes effect on the next call.
- `checkBaseUrl` — base for the HTTP probe (default
  `http://127.0.0.1:8080/static-serve/`, the in-container gate); empty
  disables probing. The tools hold no gate credentials by design: the probe
  only distinguishes routed (`401`) from not-served (`404`).

## Limitations

- `.spa.caddy` deep-link fallbacks for router-based SPAs are **not** managed
  here: a malformed one makes Caddy refuse to start, and adding or removing one
  requires a container restart. That stays a deliberate, human action.
- The real end-to-end check (content rendering, styles, router) belongs to an
  authenticated browser; the agent can only prove the HTTP status.
- There is no directory browsing: anything not linked stays 404.
