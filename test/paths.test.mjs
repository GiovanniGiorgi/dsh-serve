// Unit tests of the containment boundary: run with `node test/paths.test.mjs`.
// Only stdlib + ../paths.js are imported, so these run without a DSH profile.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { checkContainment, inside, isValidName, realAncestor, relativeLink } from '../paths.js';

// --- name validation ---------------------------------------------------------

test('valid names are single URL segments', () => {
	for (const name of ['report-2026-12', 'status.html', 'MioApp_1', 'a', 'x.min.js', 'v1.2.3-rc_1', 'app.conf.bak', 'legacy.conf']) {
		// Names are plain content: the plugin gives no server meaning to a name.
		assert.equal(isValidName(name), true, name);
	}
});

test('invalid names are refused', () => {
	const bad = [
		'', // empty
		'.', // traversal
		'..', // traversal
		'a/b', // path separator
		'/abs', // absolute
		'.hidden', // leading dot (also hides entries from plain listing)
		'-dash-first', // leading dash
		'trailing.', // trailing dot
		'a..b', // doubled dot anywhere
		'a b', // space
		'a\\b', // backslash
		'x\0y', // NUL
		'a'.repeat(65), // over 64
		42, // not a string
	];
	for (const name of bad) {
		assert.equal(isValidName(name), false, JSON.stringify(name));
	}
});

// --- lexical containment -----------------------------------------------------

test('inside compares whole segments', () => {
	assert.equal(inside('/a/b', '/a'), true);
	assert.equal(inside('/a', '/a'), true);
	assert.equal(inside('/ab', '/a'), false, 'prefix must be a full segment');
	assert.equal(inside('/a', '/a/'), true, 'trailing slash on the root is tolerated');
	assert.equal(inside('/', '/a'), false);
	assert.equal(inside('/a', '/'), true);
	assert.equal(inside('/', '/'), true);
});

test('relativeLink mirrors the container layout', () => {
	// /data and /workspace are siblings under /, so a link inside
	// /data/static-serve needs TWO levels of .. — the STATIC-SERVE.md example
	// (`../workspace/...`) would dangle.
	assert.equal(relativeLink('/data/static-serve', '/workspace/ws/site'), '../../workspace/ws/site');
	assert.equal(relativeLink('/data/static-serve', '/workspace/page.html'), '../../workspace/page.html');
});

// --- realpath of the deepest existing ancestor -------------------------------

test('realAncestor resolves existing paths and keeps missing tails', async (t) => {
	const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'static-serve-test-'));
	t.after(() => fs.rm(tmp, { recursive: true, force: true }));
	const real = await fs.realpath(tmp);
	const deep = path.join(tmp, 'a', 'b');
	await fs.mkdir(deep, { recursive: true });

	const full = await realAncestor(deep);
	assert.equal(full.exists, true);
	assert.equal(full.real, path.join(real, 'a', 'b'));

	const gone = path.join(deep, 'c', 'd.html');
	const tail = await realAncestor(gone);
	assert.equal(tail.exists, false);
	assert.equal(tail.real, path.join(real, 'a', 'b', 'c', 'd.html'));
});

// --- containment verdicts -----------------------------------------------------

async function fixture(t) {
	const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'static-serve-test-'));
	t.after(() => fs.rm(tmp, { recursive: true, force: true }));
	const root = path.join(tmp, 'workspace'); // the session workspace
	const other = path.join(tmp, 'other'); // never writable by the session
	const serve = path.join(tmp, 'static-serve');
	await fs.mkdir(path.join(root, 'site'), { recursive: true });
	await fs.mkdir(other, { recursive: true });
	await fs.mkdir(serve, { recursive: true });
	await fs.writeFile(path.join(root, 'site', 'index.html'), 'ok');
	await fs.writeFile(path.join(other, 'secret.txt'), 'no');
	return { tmp, root, other, serve };
}

test('target inside the root is accepted', async (t) => {
	const { root } = await fixture(t);
	const verdict = await checkContainment(path.join(root, 'site'), [root], true);
	assert.equal(verdict.ok, true);
	assert.equal(verdict.exists, true);
	assert.equal(verdict.root, root);
});

test('the root itself is inside (link the workspace top level)', async (t) => {
	const { root } = await fixture(t);
	const verdict = await checkContainment(root, [root], true);
	assert.equal(verdict.ok, true);
});

test('target outside every root is refused', async (t) => {
	const { other, root } = await fixture(t);
	const verdict = await checkContainment(path.join(other, 'secret.txt'), [root], true);
	assert.equal(verdict.ok, false);
	assert.equal(verdict.code, 'outside-roots');
});

test('segment-prefix lookalikes are refused', async (t) => {
	const { tmp, root } = await fixture(t);
	const verdict = await checkContainment(tmp + '-evil/file', [root], false);
	assert.equal(verdict.ok, false);
	assert.equal(verdict.code, 'outside-roots');
});

test('a symlink inside the workspace escaping outward is refused', async (t) => {
	const { root, other } = await fixture(t);
	await fs.symlink(other, path.join(root, 'escape'));
	const verdict = await checkContainment(path.join(root, 'escape', 'secret.txt'), [root], true);
	assert.equal(verdict.ok, false);
	assert.equal(verdict.code, 'escapes-through-symlink');
});

test('a dangling target inside the root: refused for create, accepted for delete', async (t) => {
	const { root } = await fixture(t);
	const gone = path.join(root, 'site', 'gone.html');
	const forCreate = await checkContainment(gone, [root], true);
	assert.equal(forCreate.ok, false);
	assert.equal(forCreate.code, 'target-missing');
	const forDelete = await checkContainment(gone, [root], false);
	assert.equal(forDelete.ok, true);
	assert.equal(forDelete.exists, false);
});

test('a dangling target behind an escaping symlink is refused even for delete', async (t) => {
	const { root, other } = await fixture(t);
	await fs.symlink(other, path.join(root, 'escape'));
	const gone = path.join(root, 'escape', 'gone.txt');
	const verdict = await checkContainment(gone, [root], false);
	assert.equal(verdict.ok, false);
	assert.equal(verdict.code, 'escapes-through-symlink');
});

test('a symlink pointing deeper into the workspace stays accepted', async (t) => {
	const { root } = await fixture(t);
	await fs.mkdir(path.join(root, 'deep', 'nest'), { recursive: true });
	await fs.symlink(path.join(root, 'deep'), path.join(root, 'shortcut'));
	const verdict = await checkContainment(path.join(root, 'shortcut', 'nest'), [root], true);
	assert.equal(verdict.ok, true);
});

test('extra granted roots count, each independently contained', async (t) => {
	const { root, other } = await fixture(t);
	// The policy grants `other` as an additional writable root: publishing from
	// it becomes legitimate, escapes from it still refused.
	const verdict = await checkContainment(path.join(other, 'secret.txt'), [root, other], true);
	assert.equal(verdict.ok, true);
	const escaped = path.join(other, 'out', 'x');
	await fs.symlink(path.join(path.dirname(root), 'nowhere'), path.join(other, 'out'));
	const verdict2 = await checkContainment(escaped, [root, other], false);
	assert.equal(verdict2.ok, false);
	assert.equal(verdict2.code, 'escapes-through-symlink');
});
