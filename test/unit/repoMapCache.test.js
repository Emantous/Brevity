const assert = require('node:assert/strict');
const fsPromises = require('node:fs/promises');
const path = require('node:path');
const test = require('node:test');
const {
	REPOSITORY_MAP_CACHE_VERSION,
	getCacheFilePath,
	openRepositoryMapCache,
	removeWorkspaceRepositoryMapCache,
} = require('../../src/core/repoMap/cache');
const { extractRepositoryMap } = require('../../src/core/repoMap/parser');

async function createTestArea() {
	return fsPromises.mkdtemp(path.join(__dirname, 'repo-map-cache-test-'));
}

function fileIndex(relativePath, name) {
	return {
		path: relativePath,
		language: 'typescript',
		status: 'parsed',
		symbols: [{
			path: relativePath,
			name,
			kind: 'function',
			location: { start: 1, end: 1 },
			signature: `function ${name}()`,
		}],
		references: [],
	};
}

test('uses exact content digests and reuses unchanged file indexes', async () => {
	const area = await createTestArea();
	const workspaceRoot = path.join(area, 'workspace');
	const storageDirectory = path.join(area, 'extension-storage');
	await fsPromises.mkdir(workspaceRoot);

	try {
		let parseCount = 0;
		let cache = await openRepositoryMapCache({ storageDirectory, workspaceRoot });
		const parse = async (name) => {
			parseCount += 1;
			return fileIndex('src/a.ts', name);
		};
		await cache.getOrParse('src/a.ts', Buffer.from('const a=1'), () => parse('first'));
		await cache.save();

		cache = await openRepositoryMapCache({ storageDirectory, workspaceRoot });
		const reused = await cache.getOrParse('src/a.ts', Buffer.from('const a=1'), () => parse('stale'));
		assert.equal(reused.symbols[0].name, 'first');
		reused.symbols[0].name = 'mutated by caller';
		const unmutated = await cache.getOrParse(
			'src/a.ts',
			Buffer.from('const a=1'),
			() => parse('also stale'),
		);
		assert.equal(unmutated.symbols[0].name, 'first');
		const changed = await cache.getOrParse('src/a.ts', Buffer.from('const a=2'), () => parse('second'));
		assert.equal(changed.symbols[0].name, 'second');
		assert.equal(parseCount, 2);
	} finally {
		await fsPromises.rm(area, { recursive: true, force: true });
	}
});

test('a parser fingerprint mismatch invalidates and rebuilds cached indexes', async () => {
	const area = await createTestArea();
	const workspaceRoot = path.join(area, 'workspace');
	const storageDirectory = path.join(area, 'extension-storage');
	await fsPromises.mkdir(workspaceRoot);

	try {
		let parseCount = 0;
		let cache = await openRepositoryMapCache({
			storageDirectory,
			workspaceRoot,
			parserFingerprint: 'parser-v1',
		});
		const unsupported = await cache.getOrParse('source.rb', Buffer.from('same source'), async () => {
			parseCount += 1;
			return {
				path: 'source.rb',
				status: 'unsupported',
				symbols: [],
				references: [],
			};
		});
		assert.equal(unsupported.status, 'unsupported');
		await cache.save();

		cache = await openRepositoryMapCache({
			storageDirectory,
			workspaceRoot,
			parserFingerprint: 'parser-v2',
		});
		assert.equal(cache.records.size, 0);
		const rebuilt = await cache.getOrParse('source.rb', Buffer.from('same source'), async () => {
			parseCount += 1;
			return fileIndex('source.rb', 'from-v2');
		});
		assert.equal(rebuilt.status, 'parsed');
		assert.equal(rebuilt.symbols[0].name, 'from-v2');
		assert.equal(parseCount, 2);
		await cache.save();
	} finally {
		await fsPromises.rm(area, { recursive: true, force: true });
	}
});

test('round-trips every valid parser error shape', async () => {
	const area = await createTestArea();
	const workspaceRoot = path.join(area, 'workspace');
	const storageDirectory = path.join(area, 'extension-storage');
	await fsPromises.mkdir(workspaceRoot);

	try {
		const errorIndexes = [
			['syntax-error', 2, 4],
			['missing-node', 3, 1],
			['parser-error', null, null],
		];
		let cache = await openRepositoryMapCache({ storageDirectory, workspaceRoot });
		for (const [kind, line, column] of errorIndexes) {
			const relativePath = `${kind}.ts`;
			const index = {
				path: relativePath,
				language: 'typescript',
				status: 'parse-error',
				symbols: [],
				references: [],
				error: { kind, line, column },
			};
			await cache.getOrParse(relativePath, Buffer.from(kind), async () => index);
		}
		await cache.save();

		cache = await openRepositoryMapCache({ storageDirectory, workspaceRoot });
		assert.equal(cache.records.size, errorIndexes.length);
		for (const [kind, line, column] of errorIndexes) {
			const relativePath = `${kind}.ts`;
			const reused = await cache.getOrParse(relativePath, Buffer.from(kind), async () => {
				assert.fail('valid cached parse errors should be reused');
			});
			assert.deepEqual(reused.error, { kind, line, column });
		}
	} finally {
		await fsPromises.rm(area, { recursive: true, force: true });
	}
});

test('does not load cache records through a symlinked cache directory', async () => {
	const area = await createTestArea();
	const workspaceRoot = path.join(area, 'workspace');
	const storageDirectory = path.join(area, 'extension-storage');
	const outsideStorage = path.join(area, 'outside-storage');
	await fsPromises.mkdir(workspaceRoot);

	try {
		let externalCache = await openRepositoryMapCache({
			storageDirectory: outsideStorage,
			workspaceRoot,
		});
		await externalCache.getOrParse('source.ts', Buffer.from('source'), () =>
			fileIndex('source.ts', 'outside'));
		await externalCache.save();
		await fsPromises.mkdir(storageDirectory);
		await fsPromises.symlink(
			path.join(outsideStorage, 'repo-map-cache'),
			path.join(storageDirectory, 'repo-map-cache'),
			'dir',
		);

		const cache = await openRepositoryMapCache({ storageDirectory, workspaceRoot });
		assert.equal(cache.records.size, 0);
		assert.equal(cache.recoveryReason, 'invalid-cache-directory');
	} finally {
		await fsPromises.rm(area, { recursive: true, force: true });
	}
});

test('does not access cache records through a symlinked storage directory', async () => {
	const area = await createTestArea();
	const workspaceRoot = path.join(area, 'workspace');
	const storageDirectory = path.join(area, 'extension-storage');
	const outsideStorage = path.join(area, 'outside-storage');
	await fsPromises.mkdir(workspaceRoot);

	try {
		let externalCache = await openRepositoryMapCache({
			storageDirectory: outsideStorage,
			workspaceRoot,
		});
		await externalCache.getOrParse('source.ts', Buffer.from('source'), () =>
			fileIndex('source.ts', 'outside'));
		await externalCache.save();
		await fsPromises.symlink(outsideStorage, storageDirectory, 'dir');

		const cache = await openRepositoryMapCache({ storageDirectory, workspaceRoot });
		assert.equal(cache.records.size, 0);
		assert.equal(cache.recoveryReason, 'invalid-storage-directory');
		await cache.getOrParse('source.ts', Buffer.from('source'), () =>
			fileIndex('source.ts', 'must-not-overwrite'));
		await assert.rejects(cache.save(), /unsafe storage path/);
		assert.equal(
			await removeWorkspaceRepositoryMapCache({ storageDirectory, workspaceRoot }),
			false,
		);
		assert.equal(
			await fsPromises.readFile(
				getCacheFilePath(outsideStorage, path.resolve(workspaceRoot)),
				'utf8',
			).then(() => true),
			true,
		);
	} finally {
		await fsPromises.rm(area, { recursive: true, force: true });
	}
});

test('additions, deletions, and renames reconcile file entries', async () => {
	const area = await createTestArea();
	const workspaceRoot = path.join(area, 'workspace');
	const storageDirectory = path.join(area, 'extension-storage');
	await fsPromises.mkdir(workspaceRoot);

	try {
		let cache = await openRepositoryMapCache({ storageDirectory, workspaceRoot });
		await cache.getOrParse('old.ts', Buffer.from('old'), () => fileIndex('old.ts', 'old'));
		await cache.getOrParse('keep.ts', Buffer.from('keep'), () => fileIndex('keep.ts', 'keep'));
		await cache.save();

		cache = await openRepositoryMapCache({ storageDirectory, workspaceRoot });
		await cache.getOrParse('renamed.ts', Buffer.from('old'), () =>
			fileIndex('renamed.ts', 'renamed'));
		await cache.getOrParse('added.ts', Buffer.from('added'), () => fileIndex('added.ts', 'added'));
		cache.retain(['keep.ts', 'renamed.ts', 'added.ts']);
		await cache.save();

		cache = await openRepositoryMapCache({ storageDirectory, workspaceRoot });
		assert.deepEqual([...cache.records.keys()].sort(), ['added.ts', 'keep.ts', 'renamed.ts']);
		assert.equal(cache.records.has('old.ts'), false);
	} finally {
		await fsPromises.rm(area, { recursive: true, force: true });
	}
});

test('corrupt and incompatible caches rebuild without touching workspace files', async () => {
	const area = await createTestArea();
	const workspaceRoot = path.join(area, 'workspace');
	const storageDirectory = path.join(area, 'extension-storage');
	await fsPromises.mkdir(workspaceRoot);
	const sourcePath = path.join(workspaceRoot, 'source.ts');
	await fsPromises.writeFile(sourcePath, 'function unchanged() {}');

	try {
		const cachePath = getCacheFilePath(storageDirectory, path.resolve(workspaceRoot));
		await fsPromises.mkdir(path.dirname(cachePath), { recursive: true });
		await fsPromises.writeFile(cachePath, '{not valid json');
		let cache = await openRepositoryMapCache({ storageDirectory, workspaceRoot });
		assert.equal(cache.records.size, 0);
		await cache.getOrParse('source.ts', await fsPromises.readFile(sourcePath), () =>
			fileIndex('source.ts', 'rebuilt'));
		await cache.save();

		const saved = JSON.parse(await fsPromises.readFile(cachePath, 'utf8'));
		saved.records['source.ts'].index.symbols[0] = { path: 'source.ts' };
		await fsPromises.writeFile(cachePath, JSON.stringify(saved));
		cache = await openRepositoryMapCache({ storageDirectory, workspaceRoot });
		assert.equal(cache.records.size, 0);
		await cache.getOrParse('source.ts', await fsPromises.readFile(sourcePath), () =>
			fileIndex('source.ts', 'corrupt-record-rebuilt'));
		await cache.save();

		const parseError = JSON.parse(await fsPromises.readFile(cachePath, 'utf8'));
		parseError.records['source.ts'].index.status = 'parse-error';
		parseError.records['source.ts'].index.error = {
			kind: 'syntax-error',
			line: 1,
			column: 1,
		};
		await fsPromises.writeFile(cachePath, JSON.stringify(parseError));
		cache = await openRepositoryMapCache({ storageDirectory, workspaceRoot });
		assert.equal(cache.records.size, 0);
		assert.equal(cache.recoveryReason, 'invalid-cache-data');
		await cache.getOrParse('source.ts', await fsPromises.readFile(sourcePath), () =>
			fileIndex('source.ts', 'parse-error-record-rebuilt'));
		await cache.save();

		for (const kind of ['', 'unrecognized']) {
			const malformedKind = JSON.parse(await fsPromises.readFile(cachePath, 'utf8'));
			malformedKind.records['source.ts'].index.status = 'parse-error';
			malformedKind.records['source.ts'].index.symbols = [];
			malformedKind.records['source.ts'].index.references = [];
			malformedKind.records['source.ts'].index.error = {
				kind,
				line: 1,
				column: 1,
			};
			await fsPromises.writeFile(cachePath, JSON.stringify(malformedKind));
			cache = await openRepositoryMapCache({ storageDirectory, workspaceRoot });
			assert.equal(cache.records.size, 0);
			await cache.getOrParse('source.ts', await fsPromises.readFile(sourcePath), () =>
				fileIndex('source.ts', `invalid-kind-${kind || 'empty'}-rebuilt`));
			await cache.save();
		}

		const malformedShape = JSON.parse(await fsPromises.readFile(cachePath, 'utf8'));
		malformedShape.records['source.ts'].index.status = 'parse-error';
		malformedShape.records['source.ts'].index.symbols = [];
		malformedShape.records['source.ts'].index.references = [];
		malformedShape.records['source.ts'].index.error = {
			kind: 'syntax-error',
			line: 1,
			column: 1,
			details: 'unexpected',
		};
		await fsPromises.writeFile(cachePath, JSON.stringify(malformedShape));
		cache = await openRepositoryMapCache({ storageDirectory, workspaceRoot });
		assert.equal(cache.records.size, 0);

		const versioned = JSON.parse(await fsPromises.readFile(cachePath, 'utf8'));
		versioned.version = REPOSITORY_MAP_CACHE_VERSION - 1;
		await fsPromises.writeFile(cachePath, JSON.stringify(versioned));
		cache = await openRepositoryMapCache({ storageDirectory, workspaceRoot });
		assert.equal(cache.records.size, 0);
		await cache.getOrParse('source.ts', await fsPromises.readFile(sourcePath), () =>
			fileIndex('source.ts', 'version-rebuilt'));
		await cache.save();

		assert.equal(await fsPromises.readFile(sourcePath, 'utf8'), 'function unchanged() {}');
		assert.equal(cache.records.get('source.ts').index.symbols[0].name, 'version-rebuilt');
	} finally {
		await fsPromises.rm(area, { recursive: true, force: true });
	}
});

test('atomic write failures leave the previous cache intact', async () => {
	const area = await createTestArea();
	const workspaceRoot = path.join(area, 'workspace');
	const storageDirectory = path.join(area, 'extension-storage');
	await fsPromises.mkdir(workspaceRoot);

	try {
		let cache = await openRepositoryMapCache({ storageDirectory, workspaceRoot });
		await cache.getOrParse('a.ts', Buffer.from('one'), () => fileIndex('a.ts', 'one'));
		await cache.save();
		const cachePath = getCacheFilePath(storageDirectory, path.resolve(workspaceRoot));
		const previousContents = await fsPromises.readFile(cachePath, 'utf8');
		const fileSystem = {
			...fsPromises,
			rename: async () => {
				throw new Error('simulated rename failure');
			},
		};

		cache = await openRepositoryMapCache({ storageDirectory, workspaceRoot, fileSystem });
		await cache.getOrParse('a.ts', Buffer.from('two'), () => fileIndex('a.ts', 'two'));
		await assert.rejects(cache.save(), /simulated rename failure/);
		assert.equal(await fsPromises.readFile(cachePath, 'utf8'), previousContents);
		assert.deepEqual(
			(await fsPromises.readdir(path.dirname(cachePath))).filter((name) => name.endsWith('.tmp')),
			[],
		);
	} finally {
		await fsPromises.rm(area, { recursive: true, force: true });
	}
});

test('workspace moves get a fresh identity and cleanup removes only the selected workspace', async () => {
	const area = await createTestArea();
	const firstWorkspace = path.join(area, 'first');
	const secondWorkspace = path.join(area, 'second');
	const movedWorkspace = path.join(area, 'moved');
	const storageDirectory = path.join(area, 'extension-storage');
	await Promise.all([
		fsPromises.mkdir(firstWorkspace),
		fsPromises.mkdir(secondWorkspace),
	]);

	try {
		for (const workspaceRoot of [firstWorkspace, secondWorkspace]) {
			const cache = await openRepositoryMapCache({ storageDirectory, workspaceRoot });
			await cache.getOrParse('a.ts', Buffer.from('source'), () =>
				fileIndex('a.ts', path.basename(workspaceRoot)));
			await cache.save();
		}
		await fsPromises.rename(firstWorkspace, movedWorkspace);
		const movedCache = await openRepositoryMapCache({
			storageDirectory,
			workspaceRoot: movedWorkspace,
		});
		assert.equal(movedCache.records.size, 0);

		await removeWorkspaceRepositoryMapCache({ storageDirectory, workspaceRoot: firstWorkspace });
		assert.equal(await fsPromises.readFile(
			getCacheFilePath(storageDirectory, path.resolve(secondWorkspace)),
			'utf8',
		).then(() => true), true);
		await assert.rejects(fsPromises.access(
			getCacheFilePath(storageDirectory, path.resolve(firstWorkspace)),
		), { code: 'ENOENT' });
		await assert.rejects(fsPromises.access(
			getCacheFilePath(storageDirectory, path.resolve(movedWorkspace)),
		), { code: 'ENOENT' });
	} finally {
		await fsPromises.rm(area, { recursive: true, force: true });
	}
});

test('repository-map parsing reuses unchanged output and refreshes changed files', async () => {
	const area = await createTestArea();
	const workspaceRoot = path.join(area, 'workspace');
	const storageDirectory = path.join(area, 'extension-storage');
	await fsPromises.mkdir(workspaceRoot);
	const sourcePath = path.join(workspaceRoot, 'source.js');

	try {
		await fsPromises.writeFile(sourcePath, 'function before() {}');
		const options = { storageDirectory };
		const workspace = [{ uri: { fsPath: workspaceRoot } }];
		const first = await extractRepositoryMap(workspace, options);
		const reused = await extractRepositoryMap(workspace, options);
		assert.deepEqual(reused, first);

		await fsPromises.writeFile(sourcePath, 'function after()  {}');
		const updated = await extractRepositoryMap(workspace, options);
		assert.deepEqual(updated.files[0].symbols.map(({ name }) => name), ['after']);

		await fsPromises.rename(sourcePath, path.join(workspaceRoot, 'renamed.js'));
		const renamed = await extractRepositoryMap(workspace, options);
		assert.deepEqual(renamed.files.map(({ path: filePath }) => filePath), ['renamed.js']);
		await fsPromises.rm(path.join(workspaceRoot, 'renamed.js'));
		const deleted = await extractRepositoryMap(workspace, options);
		assert.deepEqual(deleted.files, []);
	} finally {
		await fsPromises.rm(area, { recursive: true, force: true });
	}
});

test('repository-map caching preserves parse failures with missing unnamed tokens', async () => {
	const area = await createTestArea();
	const workspaceRoot = path.join(area, 'workspace');
	const storageDirectory = path.join(area, 'extension-storage');
	await fsPromises.mkdir(workspaceRoot);
	await fsPromises.writeFile(
		path.join(workspaceRoot, 'missing-close.js'),
		'export function missingClose() {\n\treturn 1;\n',
	);

	try {
		const workspace = [{ uri: { fsPath: workspaceRoot } }];
		const first = await extractRepositoryMap(workspace, { storageDirectory });
		assert.equal(first.files[0].status, 'parse-error');
		assert.equal(first.files[0].error.kind, 'missing-node');
		assert.ok(Number.isInteger(first.files[0].error.line));
		assert.ok(Number.isInteger(first.files[0].error.column));

		const cached = await extractRepositoryMap(workspace, { storageDirectory });
		assert.deepEqual(cached, first);
	} finally {
		await fsPromises.rm(area, { recursive: true, force: true });
	}
});
