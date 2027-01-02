const assert = require('node:assert/strict');
const test = require('node:test');
const { TASKS, runPilot } = require('../../scripts/repo-map-pilot');

test('offline pilot finds expected files and symbols without model requests', async () => {
	const definitions = [
		['src/core/repoMap/ranking.js', ['rankRepositoryMap']],
		['src/core/repoMap/promptHook.js', ['runPromptHook']],
		['src/core/repoMap/fileDiscovery.js', ['SOURCE_EXTENSIONS']],
		['src/core/repoMap/parser.js', ['LANGUAGE_BY_EXTENSION']],
		['test/unit/fileDiscovery.test.js', []],
		['test/unit/repoMapParser.test.js', []],
	];
	const files = definitions.map(([filePath, names]) => ({
		path: filePath,
		status: 'parsed',
		symbols: names.map((name) => ({
			path: filePath,
			name,
			kind: 'function',
			location: { start: 1, end: 2 },
			signature: `function ${name}() {}`,
		})),
		references: [],
	}));
	const result = await runPilot('/tmp/repository-map-pilot-test', {
		extractRepositoryMap: async () => ({ files }),
	});

	assert.equal(result.modelRequestsMade, 0);
	assert.equal(result.providerUsageMeasured, false);
	assert.equal(result.coldIndexedFiles, result.indexedFiles);
	assert.deepEqual(result.tasks.map((task) => task.id), TASKS.map((task) => task.id));
	assert.ok(result.tasks.every((task) =>
		task.expectedFilesFound && task.expectedSymbolsFound &&
		task.mapBytes > 0 && task.mapBytes <= 8192));
	assert.ok(result.coldIndexingMs >= 0);
	assert.ok(result.warmIndexingMs >= 0);
	assert.ok(result.totalOfflineMs >= 0);
	assert.ok(result.tasks.every((task) => task.mapBuildMs >= 0));
});
