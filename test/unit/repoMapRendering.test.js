const assert = require('node:assert/strict');
const test = require('node:test');
const {
	MAX_RENDERED_MAP_BYTES,
	renderRepositoryMap,
} = require('../../src/core/repoMap/rendering');

function makeFile(path, name, signature, score = 1, status = 'parsed') {
	return {
		path,
		status,
		symbols: name ? [{
			path,
			name,
			kind: 'function',
			location: { start: 2, end: 4 },
			signature,
			score,
			matchedBy: [],
		}] : [],
		references: [],
	};
}

function makeRanking(files) {
	const rankedFiles = files.map((file, index) => ({
		path: file.path,
		score: files.length - index,
		matchedBy: [],
	}));
	const symbols = files.flatMap((file) => file.symbols || []);
	return { files: rankedFiles, symbols, edges: [] };
}

test('respects exact byte limits and omits low-ranked entries deterministically', () => {
	const parsedFiles = [
		makeFile('src/first.js', 'first', 'function first() { return 1; }'),
		makeFile('src/second.js', 'second', 'function second() { return 2; }'),
	];
	const ranking = makeRanking(parsedFiles);
	const full = renderRepositoryMap(ranking, parsedFiles, { maxBytes: 10000 });
	const exact = renderRepositoryMap(ranking, parsedFiles, { maxBytes: full.byteLength });
	const oneByteShort = renderRepositoryMap(ranking, parsedFiles, {
		maxBytes: full.byteLength - 1,
	});

	assert.equal(exact.byteLength, full.byteLength);
	assert.equal(exact.text, full.text);
	assert.ok(oneByteShort.byteLength <= full.byteLength - 1);
	assert.notEqual(oneByteShort.text, full.text);

	const manyFiles = Array.from({ length: 300 }, (_, index) =>
		makeFile(`src/module-${String(index).padStart(3, '0')}.js`, `symbol${index}`,
			`function symbol${index}() { return ${index}; }`));
	const manyRanking = makeRanking(manyFiles);
	const bounded = renderRepositoryMap(manyRanking, manyFiles);
	const parsed = JSON.parse(bounded.text);

	assert.ok(bounded.byteLength <= MAX_RENDERED_MAP_BYTES);
	assert.ok(bounded.omittedFiles > 0);
	assert.equal(parsed.files[0].path, 'src/module-000.js');
	assert.equal(bounded.text, renderRepositoryMap(manyRanking, manyFiles).text);
});

test('keeps locations intact and omits an oversized signature instead of truncating it', () => {
	const parsedFiles = [makeFile('src/large.js', 'large', 'x'.repeat(20000))];
	const result = renderRepositoryMap(makeRanking(parsedFiles), parsedFiles);
	const map = JSON.parse(result.text);

	assert.ok(result.byteLength <= MAX_RENDERED_MAP_BYTES);
	assert.deepEqual(map.files[0].symbols[0].location, { start: 2, end: 4 });
	assert.equal(map.files[0].symbols[0].signature, undefined);
	assert.equal(map.files[0].symbols[0].signatureOmitted, true);
});

test('renders unsupported files as path outlines and handles empty maps', () => {
	const unsupported = makeFile('docs/diagram.rb', null, '', 1, 'unsupported');
	const map = JSON.parse(renderRepositoryMap(
		makeRanking([unsupported]),
		[unsupported],
	).text);
	assert.equal(map.files[0].path, 'docs/diagram.rb');
	assert.equal(map.files[0].outline,
		'No symbol parser available; inspect this file directly.');

	const empty = renderRepositoryMap({ files: [], symbols: [], edges: [] }, []);
	assert.deepEqual(JSON.parse(empty.text).files, []);
	assert.equal(empty.omittedFiles, 0);
	assert.equal(empty.omittedSymbols, 0);
});

test('renders a stable exact map for a single source definition', () => {
	const file = makeFile('src/map.js', 'updateMap', 'function updateMap() {}');
	const map = JSON.parse(renderRepositoryMap(makeRanking([file]), [file]).text);

	assert.deepEqual(map, {
		version: 1,
		instruction: 'Navigation hints only; open cited source files to verify.',
		files: [{
			path: 'src/map.js',
			symbols: [{
				name: 'updateMap',
				kind: 'function',
				location: { start: 2, end: 4 },
				signature: 'function updateMap() {}',
			}],
		}],
		inferredFileLinks: [],
		omitted: { files: 0, symbols: 0, relationships: 0 },
	});
});

test('preserves direct reference locations and labels inferred file links', () => {
	const from = makeFile('src/from.js', 'from', 'function from() {}');
	const to = makeFile('src/to.js', 'to', 'function to() {}');
	const ranking = makeRanking([from, to]);
	ranking.edges = [
		{
			from: {
				type: 'symbol',
				path: 'src/from.js',
				name: 'from',
				kind: 'function',
				location: { start: 2, end: 4 },
			},
			to: {
				type: 'symbol',
				path: 'src/to.js',
				name: 'to',
				kind: 'function',
				location: { start: 2, end: 4 },
			},
			evidence: 'direct',
			reference: {
				name: 'to',
				path: 'src/from.js',
				location: { start: 3, end: 3 },
			},
			weight: 1,
		},
		{
			from: { type: 'file', path: 'src/from.js' },
			to: { type: 'file', path: 'src/to.js' },
			evidence: 'inferred',
			derivedFrom: 'symbol-reference',
			count: 1,
		},
	];
	const result = renderRepositoryMap(ranking, [from, to]);
	const map = JSON.parse(result.text);
	const reference = map.files[0].symbols[0].references[0];

	assert.equal(reference.evidence, 'source-reference');
	assert.deepEqual(reference.location, { start: 3, end: 3 });
	assert.deepEqual(reference.targetLocation, { start: 2, end: 4 });
	assert.equal(map.inferredFileLinks[0].basis, 'symbol-reference');
});
