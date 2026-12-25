const assert = require('node:assert/strict');
const path = require('node:path');
const test = require('node:test');
const { extractRepositoryMap } = require('../../src/core/repoMap/parser');

const FIXTURE_ROOT = path.resolve(__dirname, '../fixtures/repo-map');
const WORKSPACE = [{ uri: { fsPath: FIXTURE_ROOT } }];

test('extracts deterministic symbols and source-located identifier references', async () => {
	const result = await extractRepositoryMap(WORKSPACE, {
		excludePatterns: ['excluded.ts'],
	});
	const files = new Map(result.files.map((file) => [file.path, file]));
	const javascript = files.get('sample.js');
	const moduleJavaScript = files.get('sample.mjs');
	const typescript = files.get('sample.ts');
	const python = files.get('sample.py');

	assert.deepEqual(
		javascript.symbols.map(({ name, kind, location }) => ({ name, kind, location })),
		[
			{ name: 'greet', kind: 'function', location: { start: 1, end: 3 } },
			{ name: 'formatter', kind: 'variable', location: { start: 4, end: 4 } },
			{ name: 'Greeter', kind: 'class', location: { start: 5, end: 9 } },
			{ name: 'say', kind: 'method', location: { start: 6, end: 8 } },
		],
	);
	assert.match(javascript.symbols[0].signature, /^function greet\(name\)/);
	assert.equal(moduleJavaScript.status, 'parsed');
	assert.deepEqual(moduleJavaScript.symbols.map(({ name }) => name), ['run']);
	assert.deepEqual(
		javascript.references.map(({ name, location }) => ({ name, location })),
		[
			{ name: 'format', location: { start: 2, end: 2 } },
			{ name: 'name', location: { start: 2, end: 2 } },
			{ name: 'value', location: { start: 4, end: 4 } },
			{ name: 'greet', location: { start: 7, end: 7 } },
			{ name: 'message', location: { start: 7, end: 7 } },
		],
	);
	assert.deepEqual(
		typescript.symbols.map(({ name, kind, location }) => ({ name, kind, location })),
		[
			{ name: 'User', kind: 'interface', location: { start: 1, end: 1 } },
			{ name: 'describe', kind: 'function', location: { start: 2, end: 4 } },
		],
	);
	assert.ok(typescript.references.some((reference) =>
		reference.name === 'User' && reference.kind === 'type' && reference.location.start === 2));
	assert.deepEqual(
		python.symbols.map(({ name, kind, location }) => ({ name, kind, location })),
		[
			{ name: 'Worker', kind: 'class', location: { start: 1, end: 3 } },
			{ name: 'run', kind: 'function', location: { start: 2, end: 3 } },
		],
	);
	assert.deepEqual(
		python.references.map(({ name, location }) => ({ name, location })),
		[
			{ name: 'render', location: { start: 3, end: 3 } },
			{ name: 'value', location: { start: 3, end: 3 } },
		],
	);
	assert.ok(result.files.every((file) =>
		[...file.symbols, ...file.references].every((entry) => entry.path === file.path)));

	const repeated = await extractRepositoryMap(WORKSPACE, {
		excludePatterns: ['excluded.ts'],
	});
	assert.deepEqual(repeated, result);
});

test('reports malformed files without emitting symbols or references', async () => {
	const result = await extractRepositoryMap(WORKSPACE, {
		excludePatterns: ['excluded.ts'],
	});
	const malformed = result.files.find((file) => file.path === 'malformed.js');

	assert.equal(malformed.status, 'parse-error');
	assert.equal(malformed.error.kind, 'syntax-error');
	assert.ok(Number.isInteger(malformed.error.line));
	assert.deepEqual(malformed.symbols, []);
	assert.deepEqual(malformed.references, []);
});

test('returns a path-only outline for unsupported grammars and skips excluded files', async () => {
	const result = await extractRepositoryMap(WORKSPACE, {
		excludePatterns: ['excluded.ts'],
	});
	const unsupported = result.files.find((file) => file.path === 'unsupported.rb');

	assert.deepEqual(unsupported, {
		path: 'unsupported.rb',
		status: 'unsupported',
		symbols: [],
		references: [],
	});
	assert.equal(result.files.some((file) => file.path === 'excluded.ts'), false);
});
