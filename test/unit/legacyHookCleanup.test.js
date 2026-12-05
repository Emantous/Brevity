const assert = require('node:assert/strict');
const fsPromises = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const {
	BREVITY_MARKER,
	cleanupLegacyHooks,
	resolvePersonalHookDirectory,
} = require('../../src/core/legacyHookCleanup');

test('legacy Copilot hook directories follow COPILOT_HOME or the default user directory', () => {
	assert.equal(
		resolvePersonalHookDirectory({ COPILOT_HOME: '/custom/copilot' }, '/home/test'),
		path.join(path.resolve('/custom/copilot'), 'hooks'),
	);
	assert.equal(
		resolvePersonalHookDirectory({}, '/home/test'),
		path.join(path.resolve('/home/test'), '.copilot', 'hooks'),
	);
});

test('legacy cleanup removes only Brevity entries from personal and workspace settings', async () => {
	const root = await fsPromises.mkdtemp(path.join(os.tmpdir(), 'brevity-legacy-cleanup-'));
	const workspace = path.join(root, 'workspace');
	const personalHookDirectory = path.join(root, '.copilot', 'hooks');
	const workspaceHookDirectory = path.join(workspace, '.github', 'hooks');
	const personalHookPath = path.join(personalHookDirectory, 'brevity.json');
	const workspaceHookPath = path.join(workspaceHookDirectory, 'rtk.json');
	const brevityEntry = { type: 'command', bash: `# ${BREVITY_MARKER}; old command` };
	const unrelatedEntry = { type: 'command', bash: 'echo keep' };
	const otherEvent = { type: 'command', bash: 'echo session' };

	try {
		await fsPromises.mkdir(personalHookDirectory, { recursive: true });
		await fsPromises.mkdir(workspaceHookDirectory, { recursive: true });
		for (const filePath of [personalHookPath, workspaceHookPath]) {
			await fsPromises.writeFile(filePath, JSON.stringify({
				version: 1,
				hooks: {
					preToolUse: [brevityEntry, unrelatedEntry],
					PreToolUse: [brevityEntry],
					sessionStart: [otherEvent],
				},
			}));
		}

		await cleanupLegacyHooks({
			workspaceFolders: [workspace],
			personalHookDirectory,
		});

		for (const filePath of [personalHookPath, workspaceHookPath]) {
			const config = JSON.parse(await fsPromises.readFile(filePath, 'utf8'));
			assert.deepEqual(config.hooks.preToolUse, [unrelatedEntry]);
			assert.equal('PreToolUse' in config.hooks, false);
			assert.deepEqual(config.hooks.sessionStart, [otherEvent]);
		}
	} finally {
		await fsPromises.rm(root, { recursive: true, force: true });
	}
});

test('legacy cleanup skips symlinked directories and reports malformed settings', async () => {
	const root = await fsPromises.mkdtemp(path.join(os.tmpdir(), 'brevity-legacy-cleanup-'));
	const workspace = path.join(root, 'workspace');
	const outsideDirectory = path.join(root, 'outside-hooks');
	const linkedDirectory = path.join(workspace, '.github', 'hooks');
	const malformedDirectory = path.join(root, 'malformed-hooks');
	const output = [];

	try {
		await fsPromises.mkdir(path.dirname(linkedDirectory), { recursive: true });
		await fsPromises.mkdir(outsideDirectory);
		await fsPromises.mkdir(malformedDirectory);
		const outsidePath = path.join(outsideDirectory, 'rtk.json');
		await fsPromises.writeFile(outsidePath, JSON.stringify({
			hooks: { preToolUse: [{ bash: BREVITY_MARKER }] },
		}));
		await fsPromises.symlink(outsideDirectory, linkedDirectory);
		await fsPromises.writeFile(path.join(malformedDirectory, 'broken.json'), '{');

		await cleanupLegacyHooks({
			workspaceFolders: [workspace],
			personalHookDirectory: malformedDirectory,
			output: (message) => output.push(message),
		});

		assert.ok(JSON.parse(await fsPromises.readFile(outsidePath, 'utf8'))
			.hooks.preToolUse[0].bash.includes(BREVITY_MARKER));
		assert.ok(output.some((message) => message.includes('containing a symlink')));
		assert.ok(output.some((message) => message.includes('malformed legacy settings')));
	} finally {
		await fsPromises.rm(root, { recursive: true, force: true });
	}
});

test('legacy cleanup allows selected directories beneath a symlinked system path', async () => {
	const root = await fsPromises.mkdtemp(path.join(os.tmpdir(), 'brevity-legacy-cleanup-'));
	const actualParent = path.join(root, 'actual');
	const aliasedParent = path.join(root, 'alias');
	const workspace = path.join(aliasedParent, 'workspace');
	const workspaceHookDirectory = path.join(workspace, '.github', 'hooks');
	const personalHookDirectory = path.join(workspace, '.copilot', 'hooks');
	const hookPath = path.join(workspaceHookDirectory, 'brevity.json');

	try {
		await fsPromises.mkdir(actualParent);
		await fsPromises.symlink(actualParent, aliasedParent, 'dir');
		await fsPromises.mkdir(workspaceHookDirectory, { recursive: true });
		await fsPromises.mkdir(personalHookDirectory, { recursive: true });
		await fsPromises.writeFile(hookPath, JSON.stringify({
			hooks: { preToolUse: [{ bash: BREVITY_MARKER }] },
		}));

		await cleanupLegacyHooks({
			workspaceFolders: [workspace],
			personalHookDirectory,
		});

		assert.equal(JSON.parse(await fsPromises.readFile(hookPath, 'utf8'))
			.hooks.preToolUse, undefined);
	} finally {
		await fsPromises.rm(root, { recursive: true, force: true });
	}
});
