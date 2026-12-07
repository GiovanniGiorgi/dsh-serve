// Host half of dsh-serve.
//
// Caddy — the gate in front of dsh — serves one folder (DSH_STATIC_SERVE_DIR,
// default `/data/static-serve`) at `/static-serve/…`, behind the same password
// as dsh. Content is published by symlinks inside it, usually pointing at
// `/workspace/…`. That folder lives outside every session workspace, so the
// session's own `bash`, `write` and `edit` cannot touch it under
// `workspace-write`; only Full access could, which this plugin exists to avoid.
//
// Plugin Host code runs outside both sandbox enforcement points (the same
// fact dsh-vault-tab uses), so these tools are the single place where the
// boundary is decided:
//
//   1. the calling session's sandbox mode must not be `read-only` — a session
//      gets here with `workspace-write`, never with less;
//   2. the target of a created link, and the target of a link allowed to be
//      deleted, must resolve — physically, not just lexically — inside the
//      directories that session may actually write: its immutable workspace
//      plus the extra roots its policy grants. A link that walks out of those
//      roots through a symlink chain is refused, so a served URL can never
//      publish bytes the session had no write access to.
//
// The tools never follow a link they did not verify, remove only symlinks
// (never real files or folders), and refuse link names ending in `.spa.caddy`
// because Caddy imports that pattern as configuration.
import path from 'node:path';
import { lstat, readdir, readlink, rename, symlink, unlink } from 'node:fs/promises';
import z from '@deepseek-ai/schemastery';
import { checkContainment, inside, isValidName, probe, relativeLink } from './paths.js';

/**
 * `root` — the served folder where symlinks are placed; empty means the
 * deployment's own `$DSH_STATIC_SERVE_DIR` (dsh-box exports it to point at
 * `/data/static-serve`), else the generic `/srv/static-serve`. Editable from
 * the plugin card.
 * `checkBaseUrl` — base used for the unauthenticated HTTP probe that follows a
 * create (`401` proves the server routes the path behind the gate, `404` means
 * the link is not being served). Empty disables probing; set it when the gate
 * listens elsewhere. Volatile so the card can edit it without a row restart.
 */

/** Generic fallback when neither the setting nor `$DSH_STATIC_SERVE_DIR` names a folder:
 *  the FHS site-data location — the neutral sibling of Apache's `DocumentRoot`. */
const DEFAULT_SERVE_DIR = '/srv/static-serve';

/** Server default resolved at module load, when the deployment's environment is
 *  already set: it seeds the Config schema, so the plugin card shows the real
 *  path instead of an empty field. */
function defaultServeDir() {
	return String(process.env.DSH_STATIC_SERVE_DIR ?? '').trim() || DEFAULT_SERVE_DIR;
}

export const Config = z.object({
	root: z
		.string()
		.default(defaultServeDir())
		.description('Absolute path of the served folder where the symlinks are placed. The field starts at the server default ($DSH_STATIC_SERVE_DIR when set, else /srv/static-serve); clearing it restores that fallback chain.')
		.volatile(),
	checkBaseUrl: z
		.string()
		.default('http://127.0.0.1:8080/static-serve/')
		.description('Base URL for the HTTP probe after publishing (empty: no probe). Expect 401: the gate answers, credentials are never held here.')
		.volatile(),
});

/** Volatile fields arrive as `{ get() }` references; plain values pass through. */
function currentValue(value) {
	return value && typeof value === 'object' && typeof value.get === 'function' ? value.get() : value;
}

/** The served folder for this call, or `undefined` when unusable. */
function serveDirOf(config) {
	let value = String(currentValue(config && config.root) ?? '').trim();
	// Precedence: the setting from the plugin card, then the deployment's own
	// variable (dsh-box exports DSH_STATIC_SERVE_DIR), then the generic default.
	if (!value) value = String(process.env.DSH_STATIC_SERVE_DIR ?? '').trim();
	if (!value) value = DEFAULT_SERVE_DIR;
	value = expandHome(value);
	if (!value || !path.isAbsolute(value) || value.includes('\0')) return void 0;
	return path.resolve(value);
}

/** Base URL for the probe, normalized to end with `/`; `undefined` when probing is off. */
function checkBaseOf(config) {
	const raw = String(currentValue(config && config.checkBaseUrl) ?? '').trim();
	if (!raw) return void 0;
	return raw.endsWith('/') ? raw : raw + '/';
}

/** `~` and `~/x` in absolute-looking input; otherwise untouched. */
function expandHome(raw) {
	if (raw === '~') return process.env.HOME || void 0;
	if (raw.startsWith('~/') && process.env.HOME) return path.join(process.env.HOME, raw.slice(2));
	return raw;
}

/**
 * The checks every mutation shares, in order: a live session, a sandbox mode
 * that is not `read-only`, and the writable roots that session's policy
 * actually resolves to. Returns `{ roots }` (workspace first) or the refusal
 * the tool hands straight back.
 */
function gate(scope, exec, tool) {
	const agent = exec && exec.agent;
	if (!agent) return { error: 'no-session', hint: `${tool} only runs for a live session: its workspace and permission mode decide what may be published.` };
	const policy = scope.get('sandboxPolicy').resolve({ session: agent.session });
	if (!policy || !policy.mode) return { error: 'unknown-mode', hint: `The sandbox policy of this session could not be resolved; ${tool} refuses.` };
	if (policy.mode === 'read-only') {
		return { error: 'session-read-only', hint: 'This session is Read Only: ask the user to raise the permission to Workspace Write, then retry. Do not use bash as a fallback — bash is confined too.' };
	}
	const roots = [policy.workspaceRoot, ...(policy.additionalWritableRoots ?? [])].map((root) => path.resolve(root));
	return { roots, mode: policy.mode };
}

/** Serve folder probed as an existing directory, or the refusal. */
async function resolvedServeDir(config) {
	const dir = serveDirOf(config);
	if (!dir) return { error: 'serve-dir-invalid', hint: 'Set an absolute served path on the dsh-serve plugin card.' };
	if (!(await probe(dir)).directory) return { error: 'serve-dir-missing', root: dir, hint: 'The served folder does not exist: create it, or set the real path on the dsh-serve plugin card.' };
	return { dir };
}

/** Unauthenticated HEAD probe; `undefined` when unreachable or disabled — it never blocks the result. */
async function probeHttp(base, urlPath) {
	if (!base) return void 0;
	try {
		const response = await fetch(new URL(urlPath.replace(/^\/static-serve\//, ''), base), { method: 'HEAD', redirect: 'manual', signal: AbortSignal.timeout(2500) });
		return response.status;
	} catch {
		return void 0;
	}
}

function refusal(code, hint) {
	return { error: code, hint };
}

const LINK_DESCRIPTION =
	'Publish content under /static-serve/ — the folder Caddy serves in front of dsh, behind the same password — by creating a symlink in the served folder. ' +
	'Runs as plugin Host code, so Workspace Write is enough: the session\u2019s own bash cannot write there and Full access is not needed. ' +
	'target is an absolute path or a path relative to this session\u2019s workspace; it must exist and resolve inside a folder this session may actually write ' +
	'(its workspace or a granted directory) — otherwise the link is refused, and a link may never escape those roots through a symlink chain. ' +
	'The stored symlink is served-folder-relative, so it survives host path changes. Answers the URL path and, unless check: false, an unauthenticated HTTP probe ' +
	'(401 = served behind the gate; 404 = not served). No restart is ever needed for plain links. ' +
	'See the static-serve docs for SPAs: a .spa.caddy deep-link fallback is not managed here and needs a container restart.';

function linkTool(scope, config) {
	return {
		name: 'static_serve_link',
		description: LINK_DESCRIPTION,
		parameters: {
			type: 'object',
			properties: {
				name: {
					type: 'string',
					description: 'Link name inside the served folder — the URL becomes /static-serve/<name>/. One segment: letter or digit first, then letters, digits, dot, dash, underscore; never ending in .spa.caddy.',
				},
				target: {
					type: 'string',
					description: 'What to publish: absolute path, ~ path, or path relative to this session\u2019s workspace. Must exist and stay inside a folder the session may write.',
				},
				replace: {
					type: 'boolean',
					description: 'True re-points an existing symlink of this name (its current target must also be inside the session\u2019s writable roots). Default false refuses an existing name.',
				},
				check: {
					type: 'boolean',
					description: 'False skips the unauthenticated HTTP probe after linking. Default true.',
				},
			},
			required: ['name', 'target'],
			additionalProperties: false,
		},
		output: {
			schema: {
				type: 'object',
				properties: {
					name: { type: 'string' },
					urlPath: { type: 'string', description: 'Public path under the gate, e.g. /static-serve/report-2026-12/.' },
					link: { type: 'string', description: 'Absolute path of the created symlink.' },
					target: { type: 'string', description: 'Raw stored link body (relative to the served folder).' },
					targetAbs: { type: 'string', description: 'Absolute published path.' },
					action: { type: 'string', enum: ['created', 'replaced'] },
					served: { type: 'boolean', description: 'True when the published path exists through the stored link.' },
					httpProbe: { type: 'integer', description: 'Status of the unauthenticated probe: 401 means Caddy serves it behind the gate. Absent when probing is off or the gate is unreachable.' },
					error: { type: 'string' },
					hint: { type: 'string' },
				},
				additionalProperties: false,
			},
			render: (args, value) => [
				{
					type: 'text',
					text: value.error
						? `static_serve_link refused (${value.error}): ${value.hint ?? ''}`.trimEnd()
						: `static_serve_link ${value.action} ${value.link} -> ${value.target} | ${value.urlPath}${value.httpProbe !== undefined ? ` | probe ${value.httpProbe ?? 'unreachable'}` : ''}`,
				},
			],
		},
		isConcurrencySafe: () => false,
		async execute(args, exec) {
			const name = String(args?.name ?? '');
			if (!isValidName(name)) return refusal('invalid-name', 'One URL segment: letter or digit first, then letters, digits, dot, dash, underscore (max 64), no path separators, not ending in .spa.caddy.');
			const gateResult = gate(scope, exec, 'static_serve_link');
			if (gateResult.error) return gateResult;
			const serve = await resolvedServeDir(config);
			if (serve.error) return serve;
			const rawTarget = String(args?.target ?? '');
			if (!rawTarget || rawTarget.includes('\0')) return refusal('target-missing', 'Give the path of the content to publish.');
			const expanded = expandHome(rawTarget.trim());
			const targetAbs = path.isAbsolute(expanded) ? path.resolve(expanded) : path.resolve(gateResult.roots[0], expanded);
			if (inside(targetAbs, serve.dir)) return refusal('targets-serve-folder', 'The target must be the content to publish, not the served folder or something inside it.');
			const contained = await checkContainment(targetAbs, gateResult.roots, true);
			if (!contained.ok) {
				const roots = gateResult.roots.map((root) => JSON.stringify(root)).join(', ');
				const hints = {
					'outside-roots': `The target is not inside a folder this session may write (${roots}). Generate the content under the session workspace first.`,
					'escapes-through-symlink': 'The target lexically sits inside the workspace but a symlink along its path leads outside the writable roots; publish the real path inside the workspace instead.',
					'target-missing': 'The target does not exist yet: generate the content first, then link it.',
					'root-missing': 'The session workspace is missing on this host; the tool cannot decide containment.',
					'target-unreadable': 'The target path could not be read; nothing was linked.',
				};
				return refusal(contained.code, hints[contained.code] ?? 'Containment refused; nothing was linked.');
			}
			const linkPath = path.join(serve.dir, name);
			let replaced = false;
			let existing;
			try {
				existing = await lstat(linkPath);
			} catch (error) {
				if (!error || (error.code !== 'ENOENT' && error.code !== 'ENOTDIR')) throw error;
			}
			if (existing) {
				if (!existing.isSymbolicLink()) return refusal('exists-not-a-link', `A real ${existing.isDirectory() ? 'folder' : 'file'} already has this name in the served folder; it is not this tool\u2019s to touch. Choose another name.`);
				if (args?.replace !== true) return refusal('exists', 'A symlink with this name already exists. Read it with static_serve_list; pass replace: true to re-point it, or static_serve_unlink to remove it.');
				const currentTarget = path.resolve(serve.dir, await readlink(linkPath));
				const currentContained = await checkContainment(currentTarget, gateResult.roots, false);
				if (!currentContained.ok) return refusal('replace-outside-roots', 'The existing link points outside this session\u2019s writable roots: it belongs to someone else. Ask the user before disturbing it.');
				replaced = true;
			}
			const isDirectory = (await probe(targetAbs)).directory;
			const body = relativeLink(serve.dir, targetAbs);
			if (existing) {
				// Atomic re-point: link aside, then rename over the old one, so a
				// failure in between never leaves the name missing or half-written.
				const tmpPath = path.join(serve.dir, `.${name}.tmp-${process.pid}-${Date.now().toString(36)}`);
				await symlink(body, tmpPath, isDirectory ? 'dir' : 'file');
				try {
					await rename(tmpPath, linkPath);
				} catch (error) {
					await unlink(tmpPath).catch(() => {});
					throw error;
				}
			} else {
				await symlink(body, linkPath, isDirectory ? 'dir' : 'file');
			}
			// Read back what the filesystem actually holds: the tool reports the
			// published fact, not the intended one.
			const stored = await readlink(linkPath);
			const verified = await probe(path.resolve(serve.dir, stored));
			const urlPath = `/static-serve/${name}${isDirectory ? '/' : ''}`;
			const httpProbe = args?.check === false ? void 0 : await probeHttp(checkBaseOf(config), urlPath);
			return { action: replaced ? 'replaced' : 'created', name, link: linkPath, target: stored, targetAbs, served: verified.exists, urlPath, ...(httpProbe === void 0 ? {} : { httpProbe }) };
		},
	};
}

const UNLINK_DESCRIPTION =
	'Remove a symlink published under /static-serve/ with static_serve_link. Only symlinks inside the served folder whose target resolves inside this session\u2019s writable roots are removed; ' +
	'real files, real folders, and links pointing elsewhere are refused — a session can never un-publish another workspace\u2019s content. Dangling links still inside the roots can be removed. ' +
	'No restart is needed.';

function unlinkTool(scope, config) {
	return {
		name: 'static_serve_unlink',
		description: UNLINK_DESCRIPTION,
		parameters: {
			type: 'object',
			properties: {
				name: { type: 'string', description: 'Exact name of the symlink inside the served folder (see static_serve_list).' },
			},
			required: ['name'],
			additionalProperties: false,
		},
		output: {
			schema: {
				type: 'object',
				properties: {
					name: { type: 'string' },
					removed: { type: 'string', description: 'Absolute path of the removed symlink.' },
					target: { type: 'string', description: 'Raw link body it carried.' },
					targetAbs: { type: 'string' },
					error: { type: 'string' },
					hint: { type: 'string' },
				},
				additionalProperties: false,
			},
			render: (args, value) => [
				{
					type: 'text',
					text: value.error
						? `static_serve_unlink refused (${value.error}): ${value.hint ?? ''}`.trimEnd()
						: `static_serve_unlink removed ${value.removed} (was -> ${value.target})`,
				},
			],
		},
		isConcurrencySafe: () => false,
		async execute(args, exec) {
			const name = String(args?.name ?? '');
			if (!isValidName(name)) return refusal('invalid-name', 'Pass the exact link name as listed by static_serve_list.');
			const gateResult = gate(scope, exec, 'static_serve_unlink');
			if (gateResult.error) return gateResult;
			const serve = await resolvedServeDir(config);
			if (serve.error) return serve;
			const linkPath = path.join(serve.dir, name);
			let info;
			try {
				info = await lstat(linkPath);
			} catch (error) {
				if (error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) return refusal('not-found', 'Nothing with that name is in the served folder.');
				throw error;
			}
			if (!info.isSymbolicLink()) return refusal('not-a-symlink', `That name is a real ${info.isDirectory() ? 'folder' : 'file'}: this tool removes only symlinks it created.`);
			const raw = await readlink(linkPath);
			const targetAbs = path.resolve(serve.dir, raw);
			const contained = await checkContainment(targetAbs, gateResult.roots, false);
			if (!contained.ok) {
				const hints = {
					'outside-roots': 'This link points outside the folders this session may write — it was published by another workspace. Ask the user before touching it.',
					'escapes-through-symlink': 'This link walks out of this session\u2019s writable roots through a symlink chain; removing links you do not own is left to the user.',
					'root-missing': 'The session workspace is missing on this host; the tool cannot decide containment.',
					'target-unreadable': 'The link target could not be read; nothing was removed.',
				};
				return refusal(contained.code, hints[contained.code] ?? 'Containment refused; nothing was removed.');
			}
			await unlink(linkPath);
			return { name, removed: linkPath, target: raw, targetAbs };
		},
	};
}

const LIST_DESCRIPTION =
	'List the served folder (the static_serve_link names currently published): every entry with its kind, raw symlink target, whether the target exists, ' +
	'and whether it resolves inside this session\u2019s writable roots. Reading is allowed in every permission mode, including Read Only.';

function listTool(scope, config) {
	return {
		name: 'static_serve_list',
		description: LIST_DESCRIPTION,
		parameters: {
			type: 'object',
			properties: {},
			additionalProperties: false,
		},
		output: {
			schema: {
				type: 'object',
				properties: {
					root: { type: 'string', description: 'Served folder listed.' },
					entries: {
						type: 'array',
						items: {
							type: 'object',
							properties: {
								name: { type: 'string' },
								kind: { type: 'string', enum: ['symlink', 'directory', 'file', 'caddy-config'], description: 'caddy-config is a *.spa.caddy file: Caddy reads it at startup.' },
								target: { type: 'string', description: 'Raw link body, symlinks only.' },
								targetAbs: { type: 'string' },
								exists: { type: 'boolean', description: 'Whether the link target exists (the entry itself, otherwise).' },
								insideSession: { type: 'boolean', description: 'Symlinks: whether the target resolves inside this session\u2019s writable roots.' },
								urlPath: { type: 'string' },
							},
							additionalProperties: false,
						},
					},
					truncated: { type: 'boolean' },
					error: { type: 'string' },
					hint: { type: 'string' },
				},
				additionalProperties: false,
			},
			render: (args, value) => [
				{
					type: 'text',
					text: value.error
						? `static_serve_list refused (${value.error}): ${value.hint ?? ''}`.trimEnd()
						: `static_serve_list ${value.root}: ${value.entries.length} entr${value.entries.length === 1 ? 'y' : 'ies'}${value.truncated ? ' (truncated)' : ''}\n` +
							value.entries.map((entry) => `${entry.name}\t${entry.kind}${entry.target ? ` -> ${entry.target}` : ''}${entry.kind === 'symlink' ? ` [${entry.exists ? 'ok' : 'dangling'}${entry.insideSession ? '' : ', not this session'}]` : ''}`).join('\n'),
				},
			],
		},
		async execute(args, exec) {
			const serve = await resolvedServeDir(config);
			if (serve.error) return serve;
			// Reading is not a mutation: no mode gate. The roots only label each
			// link; an agentless call labels nothing rather than guessing.
			const agent = exec && exec.agent;
			const roots = agent
				? (() => {
						const policy = scope.get('sandboxPolicy').resolve({ session: agent.session });
						return [policy.workspaceRoot, ...(policy.additionalWritableRoots ?? [])].map((root) => path.resolve(root));
					})()
				: void 0;
			const names = (await readdir(serve.dir)).sort();
			const cap = 300;
			const entries = [];
			for (const name of names.slice(0, cap)) {
				const target = path.join(serve.dir, name);
				const info = await lstat(target);
				if (info.isSymbolicLink()) {
					const raw = await readlink(target);
					const abs = path.resolve(serve.dir, raw);
					const verdict = roots ? await checkContainment(abs, roots, false) : void 0;
					entries.push({ name, kind: 'symlink', target: raw, targetAbs: abs, exists: (await probe(abs)).exists, ...(verdict ? { insideSession: verdict.ok } : {}), urlPath: `/static-serve/${name}` });
				} else if (info.isDirectory()) {
					entries.push({ name, kind: 'directory', urlPath: `/static-serve/${name}/` });
				} else {
					entries.push({ name, kind: name.toLowerCase().endsWith('.spa.caddy') ? 'caddy-config' : 'file', urlPath: `/static-serve/${name}` });
				}
			}
			return { root: serve.dir, entries, truncated: names.length > cap };
		},
	};
}

export function apply(ctx, config) {
	// The tools slot the agents inherit: one register per capability, all bound
	// to the same volatile config, so changing `root` or `checkBaseUrl` in the
	// plugin card takes effect on the next call without restarting the row.
	ctx.inject(['tools', 'sandboxPolicy'], (scope) => {
		scope.effect(() => scope.tools.register(linkTool(scope, config)), 'dsh-static-serve: link tool');
		scope.effect(() => scope.tools.register(unlinkTool(scope, config)), 'dsh-static-serve: unlink tool');
		scope.effect(() => scope.tools.register(listTool(scope, config)), 'dsh-static-serve: list tool');
	});
}
