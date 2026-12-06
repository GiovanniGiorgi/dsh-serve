// Path logic of @local/dsh-static-serve — the whole security boundary lives
// here, kept free of Cordis so it is unit-testable on its own (test/paths.test.mjs).
//
// The rule the tools enforce: a symlink inside the served folder may exist
// (and may be removed) only when its target resolves inside one of the
// directories the CALLING session may actually write under its sandbox policy
// — the session workspace and its explicitly granted extra roots. The check is
// lexical first, then physical: a target that lexically sits inside the root
// but walks out of it through a symlink chain is refused, because the served
// URL would then publish bytes the session never had write access to.
import path from 'node:path';
import { lstat, readlink, realpath, stat } from 'node:fs/promises';

/** Link names: one URL segment — alphanumeric start, then letters, digits, dot, dash, underscore. */
const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/**
 * Whether a name is usable as a served link. A name ending in `.spa.caddy`
 * is refused even as a symlink: Caddy imports `*.spa.caddy` from the served
 * folder as configuration at startup, and a published link must never become
 * part of the gate's config.
 */
export function isValidName(name) {
	return typeof name === 'string' && NAME_RE.test(name) && !name.includes('..') && !name.endsWith('.') && !name.toLowerCase().endsWith('.spa.caddy');
}

/** Whether `child` is `root` or below it, compared by whole path segments. Both must be normalized absolute paths. */
export function inside(child, root) {
	const c = child === '/' ? '' : child;
	const r = root === '/' ? '' : root.endsWith('/') ? root.slice(0, -1) : root;
	return c === r || c.startsWith(r + '/');
}

/**
 * Physical location of `abs` as the kernel would resolve it, following every
 * symlink hop, with `exists` telling whether the whole path exists. When the
 * walk stops at a missing component, the remainder is plain lexical text below
 * an existing physical directory — never a path reconstructed ACROSS a symlink
 * whose target does not exist yet: a dangling intermediate link aimed outward
 * (root/out -> /tmp/gone, with /tmp/gone/x queried) must report the outside
 * location, or a link created today would publish whatever appears there
 * tomorrow. `..` is applied physically, as Linux does. Throws on symlink loops.
 */
export async function realAncestor(abs) {
	let work = '/';
	let rest = abs.split('/').filter((part) => part !== '');
	let hops = 0;
	while (rest.length > 0) {
		const part = rest[0];
		if (part === '.') {
			rest = rest.slice(1);
			continue;
		}
		if (part === '..') {
			work = path.dirname(work);
			rest = rest.slice(1);
			continue;
		}
		const candidate = path.resolve(work, part);
		let info;
		try {
			info = await lstat(candidate);
		} catch (error) {
			if (error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) {
				// Nothing below `work` exists; what remains is inert text.
				return { real: path.resolve(work, ...rest), exists: false };
			}
			throw error;
		}
		if (info.isSymbolicLink()) {
			if (++hops > 40) throw new Error(`symlink loop at ${candidate}`);
			const link = await readlink(candidate);
			const target = path.isAbsolute(link) ? path.resolve(link) : path.resolve(path.dirname(candidate), link);
			rest = [target, ...rest.slice(1)];
			work = '/';
			continue;
		}
		work = candidate;
		rest = rest.slice(1);
	}
	return { real: work, exists: true };
}

/**
 * The one containment verdict shared by create, delete and list.
 *
 * @param targetAbs absolute, normalized target (the raw link resolved against the served folder)
 * @param roots absolute roots the calling session may write (workspace + granted extras)
 * @param requireExists true when a dangling target is a refusal (create), false for dangling links (delete)
 * @returns `{ ok: true, root, realTarget, exists }` or `{ ok: false, code }`
 */
export async function checkContainment(targetAbs, roots, requireExists = false) {
	const hit = roots.find((root) => inside(targetAbs, root));
	if (!hit) return { ok: false, code: 'outside-roots' };
	let realRoot;
	try {
		realRoot = await realpath(hit);
	} catch {
		return { ok: false, code: 'root-missing' };
	}
	let ancestor;
	try {
		ancestor = await realAncestor(targetAbs);
	} catch {
		return { ok: false, code: 'target-unreadable' };
	}
	if (!inside(ancestor.real, realRoot)) return { ok: false, code: 'escapes-through-symlink' };
	if (requireExists && !ancestor.exists) return { ok: false, code: 'target-missing' };
	return { ok: true, root: hit, realTarget: ancestor.real, exists: ancestor.exists };
}

/** The relative link body to store: served-folder-relative, as the container doc recommends. */
export function relativeLink(serveDir, targetAbs) {
	return path.relative(serveDir, targetAbs);
}

/** Existence and kind of one path, without throwing on the common misses. */
export async function probe(target) {
	try {
		const info = await stat(target);
		return { exists: true, directory: info.isDirectory() };
	} catch (error) {
		if (error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) return { exists: false, directory: false };
		throw error;
	}
}
