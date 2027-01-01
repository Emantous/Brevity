const assert = require('node:assert/strict');
const fsPromises = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const test = require('node:test');
const { runPromptHook } = require('../../src/core/repoMap/promptHook');

const HOOK_PATH = path.resolve(__dirname, '../../src/core/repoMap/promptHook.js');

test('adds a ranked map to the transformed prompt using the Copilot project root', async () => {
	const root = await fsPromises.mkdtemp(path.join(os.tmpdir(), 'brevity-prompt-hook-'));
	const unrelatedRoot = await fsPromises.mkdtemp(path.join(os.tmpdir(), 'brevity-other-root-'));
	const storageDirectory = path.join(root, 'extension-storage');
	const errors = [];

	try {
		await fsPromises.mkdir(path.join(root, 'src'));
		await fsPromises.writeFile(
			path.join(root, 'src', 'workflow.js'),
			'function applyChanges() { return renderView(); }\n' +
				'function renderView() { return true; }\n',
		);
		await fsPromises.writeFile(
			path.join(unrelatedRoot, 'wrong.js'),
			'function applyChanges() { return false; }\n',
		);
		const result = await runPromptHook({
			prompt: 'Update applyChanges',
			transformedPrompt: 'Original transformed prompt',
			cwd: unrelatedRoot,
			sessionId: 'ignored',
			timestamp: 1,
		}, {
			COPILOT_PROJECT_DIR: root,
			BREVITY_REPOSITORY_MAP_CACHE: storageDirectory,
		}, (message) => errors.push(message));
		const mapText = result.modifiedTransformedPrompt.split(
			'Brevity repository map (navigation hints; verify in source):\n',
		)[1];
		const map = JSON.parse(mapText);

		assert.ok(result.modifiedTransformedPrompt.startsWith('Original transformed prompt\n\n'));
		assert.deepEqual(map.files.map((file) => file.path), ['src/workflow.js']);
		assert.ok(!result.modifiedTransformedPrompt.includes('wrong.js'));
		assert.ok(map.files[0].symbols.some((symbol) => symbol.name === 'applyChanges'));
		assert.deepEqual(errors, []);
		assert.ok((await fsPromises.readdir(path.join(storageDirectory, 'repo-map-cache'))).length > 0);
	} finally {
		await fsPromises.rm(root, { recursive: true, force: true });
		await fsPromises.rm(unrelatedRoot, { recursive: true, force: true });
	}
});

test('leaves irrelevant prompts unchanged and logs malformed events', async () => {
	const messages = [];
	const irrelevant = await runPromptHook({
		prompt: 'What is the weather tomorrow?',
		transformedPrompt: 'Keep this unchanged',
	}, {
		COPILOT_PROJECT_DIR: path.resolve(__dirname, '../fixtures/repo-map'),
	}, (message) => messages.push(message));
	const malformed = await runPromptHook(null, {}, (message) => messages.push(message));

	assert.deepEqual(irrelevant, {});
	assert.deepEqual(malformed, {});
	assert.equal(messages.length, 1);
	assert.match(messages[0], /invalid-input/);
});

test('fails open and logs a generation failure without altering the prompt', async () => {
	const messages = [];
	const result = await runPromptHook({
		prompt: 'Update applyChanges',
		transformedPrompt: 'Original prompt',
	}, {}, (message) => messages.push(message), {
		extractRepositoryMap: async () => {
			throw Object.assign(new Error('simulated file read failure'), { code: 'EIO' });
		},
	});

	assert.deepEqual(result, {});
	assert.equal(messages.length, 1);
	assert.match(messages[0], /Repository map hook failed \(code: EIO\)/);
});

test('writes only a fail-open JSON response to stdout for invalid stdin', () => {
	const result = spawnSync(process.execPath, [HOOK_PATH], {
		input: '{not json',
		encoding: 'utf8',
	});

	assert.equal(result.status, 0);
	assert.equal(result.stdout, '{}\n');
	assert.match(result.stderr, /Repository map hook skipped/);
});
