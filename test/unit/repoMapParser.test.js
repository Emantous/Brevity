const assert = require('node:assert/strict');
const fsPromises = require('node:fs/promises');
const path = require('node:path');
const test = require('node:test');
const { getCacheFilePath } = require('../../src/core/repoMap/cache');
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
	const missingClose = files.get('missing-close.js');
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
	assert.equal(missingClose.status, 'parse-error');
	assert.equal(missingClose.error.kind, 'missing-node');
	assert.ok(Number.isInteger(missingClose.error.line));
	assert.ok(Number.isInteger(missingClose.error.column));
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

test('cache-open failures are logged while a fresh repository map is returned', async () => {
	const area = await fsPromises.mkdtemp(path.join(__dirname, 'repo-map-open-failure-'));
	const workspaceRoot = path.join(area, 'workspace');
	const storageDirectory = path.join(area, 'extension-storage');
	await fsPromises.mkdir(workspaceRoot);
	await fsPromises.mkdir(storageDirectory);
	await fsPromises.writeFile(path.join(workspaceRoot, 'source.js'), 'function fresh() {}');
	const fileSystem = {
		...fsPromises,
		lstat: async (filePath) => {
			if (
				filePath === path.join(storageDirectory, 'repo-map-cache') ||
				filePath.startsWith(`${path.join(storageDirectory, 'repo-map-cache')}${path.sep}`)
			) {
				throw Object.assign(new Error('simulated cache-open failure'), { code: 'EACCES' });
			}
			return fsPromises.lstat(filePath);
		},
	};
	const errors = [];
	const originalConsoleError = console.error;
	console.error = (message) => errors.push(message);

	try {
		const result = await extractRepositoryMap(
			[{ uri: { fsPath: workspaceRoot } }],
			{ storageDirectory, fileSystem },
		);

		assert.deepEqual(result.files[0].symbols.map(({ name }) => name), ['fresh']);
		assert.match(errors[0], /cache open failed/);
		assert.match(errors[0], /EACCES/);
		assert.doesNotMatch(errors[0], new RegExp(workspaceRoot));
		assert.doesNotMatch(errors[0], /simulated cache-open failure/);
	} finally {
		console.error = originalConsoleError;
		await fsPromises.rm(area, { recursive: true, force: true });
	}
});

test('cache-save failures are logged while a fresh repository map is returned', async () => {
	const area = await fsPromises.mkdtemp(path.join(__dirname, 'repo-map-save-failure-'));
	const workspaceRoot = path.join(area, 'workspace');
	const storageDirectory = path.join(area, 'extension-storage');
	await fsPromises.mkdir(workspaceRoot);
	await fsPromises.writeFile(path.join(workspaceRoot, 'source.js'), 'function fresh() {}');
	const fileSystem = {
		...fsPromises,
		rename: async () => {
			throw Object.assign(new Error('simulated cache-save failure'), { code: 'EIO' });
		},
	};
	const errors = [];
	const originalConsoleError = console.error;
	console.error = (message) => errors.push(message);

	try {
		const result = await extractRepositoryMap(
			[{ uri: { fsPath: workspaceRoot } }],
			{ storageDirectory, fileSystem },
		);

		assert.deepEqual(result.files[0].symbols.map(({ name }) => name), ['fresh']);
		assert.match(errors[0], /cache save failed/);
		assert.match(errors[0], /EIO/);
		assert.doesNotMatch(errors[0], new RegExp(workspaceRoot));
		assert.doesNotMatch(errors[0], /simulated cache-save failure/);
	} finally {
		console.error = originalConsoleError;
		await fsPromises.rm(area, { recursive: true, force: true });
	}
});

test('corrupt caches are logged without exposing workspace paths or source text', async () => {
	const area = await fsPromises.mkdtemp(path.join(__dirname, 'repo-map-corrupt-cache-'));
	const workspaceRoot = path.join(area, 'workspace');
	const storageDirectory = path.join(area, 'extension-storage');
	await fsPromises.mkdir(workspaceRoot);
	await fsPromises.writeFile(path.join(workspaceRoot, 'source.js'), 'function fresh() {}');
	const cachePath = getCacheFilePath(storageDirectory, path.resolve(workspaceRoot));
	await fsPromises.mkdir(path.dirname(cachePath), { recursive: true });
	await fsPromises.writeFile(cachePath, '{invalid json');
	const errors = [];
	const originalConsoleError = console.error;
	console.error = (message) => errors.push(message);

	try {
		const result = await extractRepositoryMap(
			[{ uri: { fsPath: workspaceRoot } }],
			{ storageDirectory },
		);

		assert.deepEqual(result.files[0].symbols.map(({ name }) => name), ['fresh']);
		assert.match(errors[0], /invalid-cache-json/);
		assert.doesNotMatch(errors[0], new RegExp(workspaceRoot));
		assert.doesNotMatch(errors[0], /function fresh/);
	} finally {
		console.error = originalConsoleError;
		await fsPromises.rm(area, { recursive: true, force: true });
	}
});

test('expected cache schema changes rebuild quietly', async () => {
	const area = await fsPromises.mkdtemp(path.join(__dirname, 'repo-map-old-cache-'));
	const workspaceRoot = path.join(area, 'workspace');
	const storageDirectory = path.join(area, 'extension-storage');
	await fsPromises.mkdir(workspaceRoot);
	await fsPromises.writeFile(path.join(workspaceRoot, 'source.js'), 'function fresh() {}');
	const cachePath = getCacheFilePath(storageDirectory, path.resolve(workspaceRoot));
	await fsPromises.mkdir(path.dirname(cachePath), { recursive: true });
	await fsPromises.writeFile(cachePath, JSON.stringify({ version: -1 }));
	const errors = [];
	const originalConsoleError = console.error;
	console.error = (message) => errors.push(message);

	try {
		const result = await extractRepositoryMap(
			[{ uri: { fsPath: workspaceRoot } }],
			{ storageDirectory },
		);

		assert.deepEqual(result.files[0].symbols.map(({ name }) => name), ['fresh']);
		assert.deepEqual(errors, []);
	} finally {
		console.error = originalConsoleError;
		await fsPromises.rm(area, { recursive: true, force: true });
	}
});
