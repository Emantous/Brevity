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

test('omits unrelated zero-score files when task-relevant entries exist', () => {
	const relevant = makeFile('src/relevant.js', 'target', 'function target() {}', 5);
	const unrelated = makeFile('src/unrelated.js', 'other', 'function other() {}', 0);
	const ranking = makeRanking([relevant, unrelated]);
	ranking.files[1].score = 0;
	const map = JSON.parse(renderRepositoryMap(ranking, [relevant, unrelated]).text);

	assert.deepEqual(map.files.map((file) => file.path), ['src/relevant.js']);
	assert.equal(map.omitted.files, 1);
});

test('reserves the relationship omission count within the byte budget', () => {
	const files = Array.from({ length: 50 }, (_, index) =>
		makeFile(`src/item-${String(index).padStart(2, '0')}.js`, `item${index}`,
			`function item${index}() { return '${'x'.repeat(160)}'; }`));
	const ranking = makeRanking(files);
	ranking.edges = files.flatMap((file, index) => files.slice(index + 1).map((other) => ({
		from: { type: 'file', path: file.path },
		to: { type: 'file', path: other.path },
		evidence: 'inferred',
		derivedFrom: 'symbol-reference',
		count: 1,
	})));
	const result = renderRepositoryMap(ranking, files);
	const map = JSON.parse(result.text);

	assert.ok(result.byteLength <= MAX_RENDERED_MAP_BYTES);
	assert.ok(map.omitted.relationships > 0);
});

test('accounts for UTF-8 bytes and keeps an omission count when file references do not fit', () => {
	const file = makeFile('src/café.js', 'résumé', 'function résumé() { return "💡"; }');
	const ranking = makeRanking([file]);
	ranking.edges = [{
		from: { type: 'file', path: file.path },
		to: { type: 'file', path: 'src/target.js' },
		evidence: 'direct',
		reference: {
			name: 'x'.repeat(20000),
			location: { start: 5, end: 5 },
		},
	}];
	const result = renderRepositoryMap(ranking, [file], { maxBytes: 300 });
	const map = JSON.parse(result.text);

	assert.equal(result.byteLength, Buffer.byteLength(result.text, 'utf8'));
	assert.ok(result.byteLength <= 300);
	assert.equal(map.files[0].references, undefined);
	assert.equal(map.files[0].omittedReferences, 1);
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
