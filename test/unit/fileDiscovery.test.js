const assert = require('node:assert/strict');
const fsPromises = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { discoverSourceFiles } = require('../../src/core/repoMap/fileDiscovery');

async function createFile(filePath, contents = 'source') {
	await fsPromises.mkdir(path.dirname(filePath), { recursive: true });
	await fsPromises.writeFile(filePath, contents);
	return filePath;
}

test('source discovery respects ignore/exclusion rules and filters unsafe or irrelevant files', async () => {
	const root = await fsPromises.mkdtemp(path.join(os.tmpdir(), 'brevity-source-discovery-'));
	const workspaceFolder = { uri: { fsPath: root } };

	try {
		await createFile(path.join(root, '.gitignore'), [
			'ignored-root.ts',
			'nested/*.ts',
		].join('\n'));
		await createFile(path.join(root, 'nested', '.gitignore'), '!allow.ts');
		const includedFile = await createFile(path.join(root, 'src', 'app.ts'));
		const alsoIncluded = await createFile(path.join(root, 'nested', 'allow.ts'));
		await createFile(path.join(root, 'nested', 'blocked.ts'));
		await createFile(path.join(root, 'ignored-root.ts'));
		await createFile(path.join(root, 'src', 'excluded.ts'));
		await createFile(path.join(root, 'src', '.env.local'));
		await createFile(path.join(root, 'src', 'credentials.json'));
		await createFile(path.join(root, 'src', 'private.pem'));
		await createFile(path.join(root, 'src', 'generated.generated.ts'));
		await createFile(path.join(root, 'src', 'bundle.min.js'));
		await createFile(path.join(root, 'node_modules', 'package', 'index.js'));
		await createFile(path.join(root, 'vendor', 'library.rs'));
		await createFile(path.join(root, 'dist', 'output.js'));
		await createFile(path.join(root, 'assets', 'image.png'));
		await createFile(path.join(root, 'src', 'large.py'), 'x'.repeat(128));

		const result = await discoverSourceFiles([workspaceFolder], {
			maxFileBytes: 64,
			excludePatterns: { '**/excluded.ts': true, '**/not-excluded.ts': false },
		});

		assert.deepEqual(result.files.map((file) => file.path), [alsoIncluded, includedFile]);
		assert.deepEqual(result.files.map((file) => file.relativePath), [
			path.join('nested', 'allow.ts'),
			path.join('src', 'app.ts'),
		]);
		assert.equal(result.skippedByReason.gitignore, 2);
		assert.equal(result.skippedByReason['workspace-exclusion'], 1);
		assert.equal(result.skippedByReason['credential-file'], 3);
		assert.equal(result.skippedByReason['unsupported-file'], 3);
		assert.equal(result.skippedByReason['excluded-directory'], 3);
		assert.equal(result.skippedByReason['oversized-file'], 1);
		assert.ok(result.files.every((file) => file.root === root));
	} finally {
		await fsPromises.rm(root, { recursive: true, force: true });
	}
});

test('source discovery skips symlinked files and directories without following them', async () => {
	const root = await fsPromises.mkdtemp(path.join(os.tmpdir(), 'brevity-source-symlink-'));
	const outside = await fsPromises.mkdtemp(path.join(os.tmpdir(), 'brevity-source-linked-'));
	const workspaceFolder = { uri: { fsPath: root } };

	try {
		const outsideFile = await createFile(path.join(outside, 'source.ts'));
		const linkedFile = path.join(root, 'src', 'linked.ts');
		const linkedDirectory = path.join(root, 'linked');
		await fsPromises.mkdir(path.dirname(linkedFile), { recursive: true });
		await fsPromises.symlink(outsideFile, linkedFile);
		await fsPromises.symlink(outside, linkedDirectory, 'dir');
		const safeFile = await createFile(path.join(root, 'src', 'safe.ts'));

		const result = await discoverSourceFiles([workspaceFolder]);

		assert.deepEqual(result.files.map((file) => file.path), [safeFile]);
		assert.equal(result.skippedByReason.symlink, 2);
		assert.equal(result.skippedByReason['outside-workspace'], undefined);
	} finally {
		await fsPromises.rm(root, { recursive: true, force: true });
		await fsPromises.rm(outside, { recursive: true, force: true });
	}
});

test('source discovery handles multiple roots deterministically and empty workspaces', async () => {
	const roots = await Promise.all([
		fsPromises.mkdtemp(path.join(os.tmpdir(), 'brevity-source-root-a-')),
		fsPromises.mkdtemp(path.join(os.tmpdir(), 'brevity-source-root-b-')),
	]);
	const workspaceFolders = roots.map((root) => ({ uri: { fsPath: root } }));

	try {
		const first = await createFile(path.join(roots[0], 'z.ts'));
		const second = await createFile(path.join(roots[1], 'a.py'));
		const result = await discoverSourceFiles(workspaceFolders);
		assert.deepEqual(result.files.map((file) => file.path), [first, second]);
		assert.deepEqual(await discoverSourceFiles([]), {
			files: [],
			skippedByReason: {},
		});
	} finally {
		await Promise.all(roots.map((root) => fsPromises.rm(root, { recursive: true, force: true })));
	}
});

test('source discovery propagates unexpected filesystem failures', async () => {
	const root = await fsPromises.mkdtemp(path.join(os.tmpdir(), 'brevity-source-error-'));
	const fileSystem = {
		lstat: (...args) => fsPromises.lstat(...args),
		realpath: (...args) => fsPromises.realpath(...args),
		readFile: (...args) => fsPromises.readFile(...args),
		readdir: async () => {
			throw new Error('search failed');
		},
	};

	try {
		await assert.rejects(() => discoverSourceFiles([{
			uri: { fsPath: root },
		}], { fileSystem }), /search failed/);
	} finally {
		await fsPromises.rm(root, { recursive: true, force: true });
	}
});
