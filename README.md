# dsh-serve

A [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) (dsh)
plugin that lets an agent session publish pages and static web builds into the
folder served at `/static-serve/` **without Full access**, through three narrow
tools that enforce the boundary themselves.

Built for (and tested with) the [dsh-box](https://github.com/GiovanniGiorgi/dsh-box)
container: its HTTP gate serves one folder (`/data/static-serve`) at
`/static-serve/…`, behind the same password as dsh. That folder lives outside
every session workspace, so under `workspace-write` the session's own `bash`,
`write` and `edit` cannot touch it — publishing would otherwise require Full
access. The plugin performs the one operation needed (place or remove a
symlink) while refusing anything the calling session had no write access to.

In a dsh-box deployment the defaults work out of the box: the card field `root`
is pre-filled with `$DSH_STATIC_SERVE_DIR` (exported by the container
entrypoint, pointing at `/data/static-serve`); without that variable the
generic default is `/srv/static-serve`, and clearing the field restores the
chain. The probe defaults to `http://127.0.0.1:8080/static-serve/`.

## Tools

| Tool | What it does |
|---|---|
| `static_serve_link` | Creates (or with `replace: true` re-points, atomically) a served symlink `/data/static-serve/<name>` → a target inside the calling session's writable roots. The stored link is served-folder-relative, so it survives host path changes. Unless `check: false`, the result includes an unauthenticated HTTP probe of the published path. |
| `static_serve_unlink` | Removes a served symlink. Only symlinks; real files and folders are refused. |
| `static_serve_list` | Lists the served folder: kind, raw target, target existence, whether it resolves inside this session's roots. Read-only sessions may call it. |

## Security model (summary)

- The target of a created or removed link must resolve — **physically**, not
  just lexically — inside the directories the calling session may actually
  write (its workspace plus granted roots). Symlink chains that walk out of
  those roots are refused: a served URL can never publish bytes the session
  could not write, and one session can neither publish nor un-publish another's.
- The calling session must not be `read-only`; `workspace-write` is the regime
  this plugin serves, and Full access is never required.
- Link names are single URL segments, treated as plain content: the plugin
  gives no server meaning to a name.
- No credentials are held or needed: the post-publish probe is deliberately
  unauthenticated (`401` = routed behind the gate, `404` = not served).

Full details: [docs/DETAIL.md](docs/DETAIL.md).

## Scope notes

- SPAs with a router: build them with hash routing (Angular:
  `provideRouter(routes, withHashLocation())`) — the server then only ever sees
  the app root, and publishing needs no configuration or restart. Deep-link
  fallbacks would be server configuration: out of scope here. See the dsh-box
  documentation for the convention.
- The plugin is currently shaped around a dsh-box-style setup (HTTP gate with a
  `/static-serve/` prefix and basic auth). A generic mode for other HTTP
  servers (Apache, Tomcat, …) may come later; nothing of the containment model
  depends on a particular server.

## Install

```bash
dsh plugin add https://github.com/GiovanniGiorgi/dsh-serve
```

The package is published under the name `@local/dsh-static-serve`
(`cordis.patch.yml` mounts it into the agent composition); rename at the next
release if you install it under another name.

## Development

```bash
npm test        # pure path-logic tests (test/paths.test.mjs)
```

`cordis.patch.yml` includes a Host HMR convenience entry for live-editing the
plugin during development; drop it on a frozen production box.

## License

MIT — see [LICENSE](LICENSE).
