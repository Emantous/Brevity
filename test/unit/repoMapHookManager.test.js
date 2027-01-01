const assert = require('node:assert/strict');
const fsPromises = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const {
	CACHE_DIRECTORY_ENV,
	HOOK_EVENT,
	HOOK_FILE_NAME,
	HOOK_MARKER,
	HOOK_MARKER_ENV,
	RepositoryMapHookManager,
} = require('../../src/core/repoMap/hookManager');

async function createWorkspace() {
	const root = await fsPromises.mkdtemp(path.join(os.tmpdir(), 'brevity-map-hook-'));
	return {
		root,
		hookPath: path.join(root, '.github', 'hooks', HOOK_FILE_NAME),
	};
}

function createManager(root, output = () => {}, fileSystem = fsPromises) {
	return new RepositoryMapHookManager({
		workspaceFolders: [root],
		runnerPath: path.join('extension path', 'src', 'core', 'repoMap', 'promptHook.js'),
		cacheDirectory: path.join(root, 'extension storage'),
		output,
		fileSystem,
	});
}

test('installs an atomic workspace hook and removes only its owned file', async () => {
	const workspace = await createWorkspace();
	const manager = createManager(workspace.root);

	try {
		assert.deepEqual(await manager.installWorkspace(), [{
			path: workspace.hookPath,
			installed: true,
			conflict: false,
		}]);
		const configuration = JSON.parse(await fsPromises.readFile(workspace.hookPath, 'utf8'));
		const [entry] = configuration.hooks[HOOK_EVENT];
		assert.equal(configuration.version, 1);
		assert.equal(entry.type, 'command');
		assert.ok(entry.bash.includes("'extension path/src/core/repoMap/promptHook.js'"));
		assert.ok(entry.powershell.includes("'extension path/src/core/repoMap/promptHook.js'"));
		assert.equal(entry.env[HOOK_MARKER_ENV], HOOK_MARKER);
		assert.equal(entry.env[CACHE_DIRECTORY_ENV], path.join(workspace.root, 'extension storage'));
		assert.equal(entry.timeoutSec, 30);

		assert.deepEqual(await manager.uninstallWorkspace(), [{
			path: workspace.hookPath,
			removed: true,
		}]);
		await assert.rejects(fsPromises.access(workspace.hookPath), { code: 'ENOENT' });
	} finally {
		await fsPromises.rm(workspace.root, { recursive: true, force: true });
	}
});

test('merges with a valid user hook file and preserves it on removal', async () => {
	const workspace = await createWorkspace();
	const manager = createManager(workspace.root);
	const original = JSON.stringify({
		version: 1,
		hooks: { sessionStart: [{ type: 'command', bash: 'user command' }] },
	});

	try {
		await fsPromises.mkdir(path.dirname(workspace.hookPath), { recursive: true });
		await fsPromises.writeFile(workspace.hookPath, original);
		assert.deepEqual(await manager.installWorkspace(), [{
			path: workspace.hookPath,
			installed: true,
			conflict: false,
		}]);
		const installed = JSON.parse(await fsPromises.readFile(workspace.hookPath, 'utf8'));
		assert.deepEqual(installed.hooks.sessionStart, [{ type: 'command', bash: 'user command' }]);
		assert.equal(installed.hooks[HOOK_EVENT].length, 1);
		assert.deepEqual(await manager.uninstallWorkspace(), [{
			path: workspace.hookPath,
			removed: true,
		}]);
		const removed = JSON.parse(await fsPromises.readFile(workspace.hookPath, 'utf8'));
		assert.deepEqual(removed.hooks.sessionStart, [{ type: 'command', bash: 'user command' }]);
		assert.equal(removed.hooks[HOOK_EVENT], undefined);
	} finally {
		await fsPromises.rm(workspace.root, { recursive: true, force: true });
	}
});

test('does not overwrite an unsupported user hook configuration', async () => {
	const workspace = await createWorkspace();
	const manager = createManager(workspace.root);
	const original = JSON.stringify({ version: 2, hooks: {} });

	try {
		await fsPromises.mkdir(path.dirname(workspace.hookPath), { recursive: true });
		await fsPromises.writeFile(workspace.hookPath, original);
		assert.equal((await manager.installWorkspace())[0].error, true);
		assert.equal(await fsPromises.readFile(workspace.hookPath, 'utf8'), original);
	} finally {
		await fsPromises.rm(workspace.root, { recursive: true, force: true });
	}
});

test('updates and removes only its marked entry in a shared owned configuration', async () => {
	const workspace = await createWorkspace();
	const manager = createManager(workspace.root);
	const userEntry = { type: 'command', bash: 'preserve this command' };
	const config = {
		version: 1,
		ownerNote: 'keep user data',
		hooks: {
			[HOOK_EVENT]: [
				userEntry,
				{ type: 'command', env: { [HOOK_MARKER_ENV]: HOOK_MARKER }, bash: 'old Brevity command' },
			],
			sessionStart: [userEntry],
		},
	};

	try {
		await fsPromises.mkdir(path.dirname(workspace.hookPath), { recursive: true });
		await fsPromises.writeFile(workspace.hookPath, JSON.stringify(config));
		await manager.installWorkspace();
		const updated = JSON.parse(await fsPromises.readFile(workspace.hookPath, 'utf8'));
		assert.equal(updated.ownerNote, 'keep user data');
		assert.deepEqual(updated.hooks[HOOK_EVENT][0], userEntry);
		assert.equal(updated.hooks[HOOK_EVENT].filter((entry) =>
			entry.env && entry.env[HOOK_MARKER_ENV] === HOOK_MARKER).length, 1);
		assert.deepEqual(updated.hooks.sessionStart, [userEntry]);

		assert.deepEqual(await manager.uninstallWorkspace(), [{
			path: workspace.hookPath,
			removed: true,
		}]);
		const cleaned = JSON.parse(await fsPromises.readFile(workspace.hookPath, 'utf8'));
		assert.deepEqual(cleaned.hooks[HOOK_EVENT], [userEntry]);
		assert.deepEqual(cleaned.hooks.sessionStart, [userEntry]);
		assert.equal(cleaned.ownerNote, 'keep user data');
	} finally {
		await fsPromises.rm(workspace.root, { recursive: true, force: true });
	}
});

test('refuses symlink destinations without changing their targets', async () => {
	const workspace = await createWorkspace();
	const outside = path.join(workspace.root, 'outside.json');
	const manager = createManager(workspace.root);

	try {
		await fsPromises.mkdir(path.dirname(workspace.hookPath), { recursive: true });
		await fsPromises.writeFile(outside, 'user data');
		await fsPromises.symlink(outside, workspace.hookPath);
		assert.equal((await manager.installWorkspace())[0].error, true);
		assert.equal((await manager.uninstallWorkspace())[0].error, true);
		assert.equal(await fsPromises.readFile(outside, 'utf8'), 'user data');
	} finally {
		await fsPromises.rm(workspace.root, { recursive: true, force: true });
	}
});

test('refuses symlinked hook directories without writing outside the workspace', async () => {
	const workspace = await createWorkspace();
	const outside = await fsPromises.mkdtemp(path.join(os.tmpdir(), 'brevity-map-hook-outside-'));
	const githubDirectory = path.join(workspace.root, '.github');

	try {
		await fsPromises.symlink(outside, githubDirectory);
		assert.equal((await createManager(workspace.root).installWorkspace())[0].error, true);
		assert.deepEqual(await fsPromises.readdir(outside), []);
	} finally {
		await fsPromises.rm(workspace.root, { recursive: true, force: true });
		await fsPromises.rm(outside, { recursive: true, force: true });
	}
});

test('leaves malformed configuration untouched and reports the failure', async () => {
	const workspace = await createWorkspace();
	const messages = [];
	const manager = createManager(workspace.root, (message) => messages.push(message));

	try {
		await fsPromises.mkdir(path.dirname(workspace.hookPath), { recursive: true });
		await fsPromises.writeFile(workspace.hookPath, '{invalid');
		assert.equal((await manager.installWorkspace())[0].error, true);
		assert.equal(await fsPromises.readFile(workspace.hookPath, 'utf8'), '{invalid');
		assert.ok(messages.some((message) => message.includes('installation failed')));
	} finally {
		await fsPromises.rm(workspace.root, { recursive: true, force: true });
	}
});

test('atomic write failure preserves the previous configuration and removes its temporary file', async () => {
	const workspace = await createWorkspace();
	const original = JSON.stringify({ version: 1, hooks: { sessionStart: [] } });
	const messages = [];
	const fileSystem = {
		...fsPromises,
		rename: async () => {
			throw Object.assign(new Error('simulated rename failure'), { code: 'EIO' });
		},
	};
	const manager = createManager(workspace.root, (message) => messages.push(message), fileSystem);

	try {
		await fsPromises.mkdir(path.dirname(workspace.hookPath), { recursive: true });
		await fsPromises.writeFile(workspace.hookPath, original);
		assert.equal((await manager.installWorkspace())[0].error, true);
		assert.equal(await fsPromises.readFile(workspace.hookPath, 'utf8'), original);
		assert.deepEqual(
			(await fsPromises.readdir(path.dirname(workspace.hookPath)))
				.filter((name) => name.endsWith('.tmp')),
			[],
		);
		assert.ok(messages.some((message) => message.includes('code: EIO')));
	} finally {
		await fsPromises.rm(workspace.root, { recursive: true, force: true });
	}
});
