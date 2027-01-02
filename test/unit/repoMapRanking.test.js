const assert = require('node:assert/strict');
const test = require('node:test');
const { rankRepositoryMap } = require('../../src/core/repoMap/ranking');

const FILES = [
	{
		path: 'src/entry.js',
		status: 'parsed',
		symbols: [
			{ path: 'src/entry.js', name: 'run', kind: 'function', location: { start: 1, end: 3 } },
		],
		references: [
			{ path: 'src/entry.js', name: 'render', location: { start: 2, end: 2 } },
			{ path: 'src/entry.js', name: 'get', location: { start: 3, end: 3 } },
		],
	},
	{
		path: 'src/render.js',
		status: 'parsed',
		symbols: [
			{ path: 'src/render.js', name: 'render', kind: 'function', location: { start: 1, end: 3 } },
			{ path: 'src/render.js', name: 'formatView', kind: 'function', location: { start: 5, end: 7 } },
		],
		references: [
			{ path: 'src/render.js', name: 'formatView', location: { start: 2, end: 2 } },
		],
	},
	{
		path: 'src/legacy.js',
		status: 'parsed',
		symbols: [
			{ path: 'src/legacy.js', name: 'render', kind: 'function', location: { start: 1, end: 3 } },
			{ path: 'src/legacy.js', name: 'get', kind: 'function', location: { start: 5, end: 7 } },
		],
		references: [],
	},
	{
		path: 'docs/overview.js',
		status: 'unsupported',
		symbols: [],
		references: [],
	},
];

test('ranks mentioned paths and connected symbols with direct and inferred evidence', () => {
	const result = rankRepositoryMap(FILES, 'Fix run in src/entry.js');

	assert.equal(result.files[0].path, 'src/entry.js');
	assert.equal(result.files[0].score, 8);
	assert.equal(result.symbols[0].name, 'run');
	assert.ok(result.symbols[0].matchedBy.includes('task:identifier'));
	assert.ok(result.symbols.some((symbol) =>
		symbol.name === 'formatView' && symbol.matchedBy.includes('related-by-reference')));
	assert.ok(result.edges.some((edge) =>
		edge.evidence === 'direct' && edge.from.type === 'symbol' && edge.to.name === 'render'));
	assert.ok(result.edges.some((edge) =>
		edge.evidence === 'inferred' && edge.derivedFrom === 'symbol-reference' &&
		edge.from.path === 'src/entry.js' && edge.to.path === 'src/render.js'));
	const directEdges = result.edges.filter((edge) =>
		edge.evidence === 'direct' && edge.from.path === 'src/entry.js');
	assert.equal(directEdges.find((edge) => edge.to.name === 'render').weight, 0.5);
	assert.equal(directEdges.find((edge) => edge.to.name === 'get').weight, 0.25);
});

test('splits duplicate definitions deterministically and dampens common identifiers', () => {
	const result = rankRepositoryMap(FILES, 'render get');
	const duplicates = result.symbols.filter((symbol) => symbol.name === 'render');
	const commonIdentifier = result.symbols.find((symbol) => symbol.name === 'get');

	assert.deepEqual(duplicates.map((symbol) => symbol.path), [
		'src/legacy.js',
		'src/render.js',
	]);
	assert.equal(duplicates[0].score, duplicates[1].score);
	assert.ok(duplicates[0].score > commonIdentifier.score);
	assert.deepEqual(rankRepositoryMap(FILES, 'render get'), result);
});

test('uses current-work context at lower weight and keeps empty maps stable', () => {
	const contextual = rankRepositoryMap(FILES, '', {
		context: 'formatView',
		currentFiles: ['src/legacy.js'],
	});
	assert.ok(contextual.symbols.find((symbol) => symbol.name === 'formatView')
		.matchedBy.includes('context:identifier'));
	assert.ok(contextual.files.find((file) => file.path === 'src/legacy.js')
		.matchedBy.includes('context:path'));

	const empty = rankRepositoryMap([], '');
	assert.deepEqual(empty, { files: [], symbols: [], edges: [] });
	assert.deepEqual(rankRepositoryMap(FILES, ''), rankRepositoryMap(FILES, ''));
});

test('ranks an explicitly named symbol above other symbols from its mentioned file', () => {
	const sameFile = [{
		path: 'src/feature.js',
		status: 'parsed',
		symbols: [
			{ path: 'src/feature.js', name: 'target', kind: 'function', location: { start: 1, end: 2 } },
			{ path: 'src/feature.js', name: 'unrelated', kind: 'function', location: { start: 4, end: 5 } },
		],
		references: [],
	}];
	const result = rankRepositoryMap(sameFile, 'Update target in src/feature.js');

	assert.ok(result.symbols.find((symbol) => symbol.name === 'target').score >
		result.symbols.find((symbol) => symbol.name === 'unrelated').score);
});
