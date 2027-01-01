const fsPromises = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { performance } = require('node:perf_hooks');
const { extractRepositoryMap } = require('../src/core/repoMap/parser');
const { rankRepositoryMap } = require('../src/core/repoMap/ranking');
const { renderRepositoryMap } = require('../src/core/repoMap/rendering');

const TASKS = [
	{
		id: 'exact-symbol',
		prompt: 'Fix rankRepositoryMap to rank explicitly named symbols before related definitions.',
		expectedFiles: ['src/core/repoMap/ranking.js'],
		expectedSymbols: ['rankRepositoryMap'],
	},
	{
		id: 'unfamiliar-file',
		prompt: 'Keep runPromptHook fail-open when the Copilot project root is missing.',
		expectedFiles: ['src/core/repoMap/promptHook.js'],
		expectedSymbols: ['runPromptHook'],
	},
	{
		id: 'cross-file-change',
		prompt: 'Add .mjsx to SOURCE_EXTENSIONS in src/core/repoMap/fileDiscovery.js and map it to JavaScript in LANGUAGE_BY_EXTENSION in src/core/repoMap/parser.js. Add focused tests in test/unit/fileDiscovery.test.js and test/unit/repoMapParser.test.js while preserving .jsx support.',
		expectedFiles: [
			'src/core/repoMap/fileDiscovery.js',
			'src/core/repoMap/parser.js',
			'test/unit/fileDiscovery.test.js',
			'test/unit/repoMapParser.test.js',
		],
		expectedSymbols: ['SOURCE_EXTENSIONS', 'LANGUAGE_BY_EXTENSION'],
	},
];
const PILOT_EXCLUDES = ['scripts/repo-map-pilot.js', 'test/unit/repoMapPilot.test.js'];

function elapsedMilliseconds(startedAt) {
	return Number((performance.now() - startedAt).toFixed(1));
}

async function runPilot(workspaceRoot = process.cwd(), dependencies = {}) {
	const pilotStartedAt = performance.now();
	const root = path.resolve(workspaceRoot);
	const extract = dependencies.extractRepositoryMap || extractRepositoryMap;
	const storageDirectory = await fsPromises.mkdtemp(
		path.join(os.tmpdir(), 'brevity-repo-map-pilot-'),
	);
	try {
		const workspaceFolders = [{ uri: { fsPath: root } }];
		let startedAt = performance.now();
		const options = { storageDirectory, excludePatterns: PILOT_EXCLUDES };
		const cold = await extract(workspaceFolders, options);
		const coldIndexingMs = elapsedMilliseconds(startedAt);

		startedAt = performance.now();
		const warm = await extract(workspaceFolders, options);
		const warmIndexingMs = elapsedMilliseconds(startedAt);

		const results = TASKS.map((task) => {
			const mapStartedAt = performance.now();
			let phaseStartedAt = performance.now();
			const ranking = rankRepositoryMap(warm.files, task.prompt);
			const rankingMs = elapsedMilliseconds(phaseStartedAt);
			const relevant = ranking.files.some((file) => file.score > 0);
			phaseStartedAt = performance.now();
			const rendered = relevant ? renderRepositoryMap(ranking, warm.files) : null;
			const renderingMs = elapsedMilliseconds(phaseStartedAt);
			const renderedMap = rendered ? JSON.parse(rendered.text) : { files: [] };
			const includedPaths = new Set(renderedMap.files.map((file) => file.path));
			const includedSymbols = new Set(renderedMap.files.flatMap((file) =>
				file.symbols.map((symbol) => symbol.name)));
			const missingExpectedFiles = task.expectedFiles.filter((file) =>
				!includedPaths.has(file));
			const missingExpectedSymbols = task.expectedSymbols.filter((symbol) =>
				!includedSymbols.has(symbol));

			return {
				id: task.id,
				prompt: task.prompt,
				expectedFiles: task.expectedFiles,
				includedFiles: [...includedPaths].sort(),
				missingExpectedFiles,
				expectedSymbols: task.expectedSymbols,
				includedSymbols: [...includedSymbols].sort(),
				missingExpectedSymbols,
				expectedFilesFound: missingExpectedFiles.length === 0,
				expectedSymbolsFound: missingExpectedSymbols.length === 0,
				mapBytes: rendered ? rendered.byteLength : 0,
				rankingMs,
				renderingMs,
				mapBuildMs: elapsedMilliseconds(mapStartedAt),
			};
		});

		return {
			workspaceRoot: root,
			modelRequestsMade: 0,
			providerUsageMeasured: false,
			coldIndexedFiles: cold.files.length,
			indexedFiles: warm.files.length,
			coldIndexingMs,
			warmIndexingMs,
			totalOfflineMs: elapsedMilliseconds(pilotStartedAt),
			tasks: results,
		};
	} finally {
		await fsPromises.rm(storageDirectory, { recursive: true, force: true });
	}
}

if (require.main === module) {
	runPilot().then((result) => {
		process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
	}).catch((error) => {
		console.error(`[Brevity] Repository-map pilot failed (${error.code || 'unknown'}).`);
		process.exitCode = 1;
	});
}

module.exports = {
	TASKS,
	runPilot,
};
