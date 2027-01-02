const MAX_RENDERED_MAP_BYTES = 8192;
const MAX_REFERENCES_PER_SYMBOL = 8;

function compareText(left, right) {
	return left < right ? -1 : left > right ? 1 : 0;
}

function normalizeRelativePath(filePath) {
	if (typeof filePath !== 'string' || filePath.length === 0) {
		return null;
	}
	const normalized = filePath.replace(/\\/g, '/');
	if (
		normalized.startsWith('/') ||
		/^[A-Za-z]:/.test(normalized) ||
		normalized.split('/').includes('..')
	) {
		return null;
	}
	return normalized;
}

function isValidLocation(location) {
	return location &&
		Number.isSafeInteger(location.start) &&
		Number.isSafeInteger(location.end) &&
		location.start > 0 &&
		location.end >= location.start;
}

function buildReference(edge, outgoing) {
	const endpoint = outgoing ? edge.to : edge.from;
	return {
		name: edge.reference.name,
		location: edge.reference.location,
		evidence: 'source-reference',
		path: normalizeRelativePath(endpoint.path),
		...(endpoint.type === 'symbol' ? { symbol: endpoint.name } : {}),
		...(endpoint.location
			? { [outgoing ? 'targetLocation' : 'sourceLocation']: endpoint.location }
			: {}),
	};
}

function symbolKey(symbol) {
	return JSON.stringify([
		symbol.path,
		symbol.name,
		symbol.kind,
		symbol.location.start,
		symbol.location.end,
	]);
}

function compareReferences(left, right) {
	return left.location.start - right.location.start ||
		compareText(left.path, right.path) ||
		compareText(left.symbol || '', right.symbol || '');
}

function createReferenceIndexes(edges) {
	const outgoingBySymbol = new Map();
	const incomingBySymbol = new Map();
	const byFile = new Map();

	for (const edge of edges) {
		if (edge.evidence !== 'direct' || !edge.reference ||
			!isValidLocation(edge.reference.location)) {
			continue;
		}

		if (edge.from.type === 'symbol' && normalizeRelativePath(edge.to.path)) {
			const key = symbolKey(edge.from);
			const references = outgoingBySymbol.get(key) || [];
			references.push(buildReference(edge, true));
			outgoingBySymbol.set(key, references);
		}
		if (edge.to.type === 'symbol' && normalizeRelativePath(edge.from.path)) {
			const key = symbolKey(edge.to);
			const references = incomingBySymbol.get(key) || [];
			references.push(buildReference(edge, false));
			incomingBySymbol.set(key, references);
		}
		if (edge.from.type === 'file' && normalizeRelativePath(edge.to.path)) {
			const references = byFile.get(edge.from.path) || [];
			references.push({
				name: edge.reference.name,
				location: edge.reference.location,
				evidence: 'source-reference',
				path: normalizeRelativePath(edge.to.path),
				...(edge.to.type === 'symbol' ? { symbol: edge.to.name } : {}),
				...(edge.to.location ? { targetLocation: edge.to.location } : {}),
			});
			byFile.set(edge.from.path, references);
		}
	}

	for (const index of [outgoingBySymbol, incomingBySymbol, byFile]) {
		for (const references of index.values()) {
			references.sort(compareReferences);
		}
	}

	return { outgoingBySymbol, incomingBySymbol, byFile };
}

function getReferenceSummary(references) {
	const selected = references.slice(0, MAX_REFERENCES_PER_SYMBOL);
	return {
		references: selected,
		omitted: references.length - selected.length,
	};
}

function serialize(map) {
	const text = JSON.stringify(map);
	return { text, byteLength: Buffer.byteLength(text, 'utf8') };
}

function createMap() {
	return {
		version: 1,
		instruction: 'Navigation hints only; open cited source files to verify.',
		files: [],
		inferredFileLinks: [],
		omitted: { files: 0, symbols: 0, relationships: 0 },
	};
}

function updateOmittedCount(map, key, value, currentSize) {
	const previousValue = map.omitted[key];
	map.omitted[key] = value;
	return currentSize +
		Buffer.byteLength(JSON.stringify(value), 'utf8') -
		Buffer.byteLength(JSON.stringify(previousValue), 'utf8');
}

function addSymbolEntry(map, fileEntry, symbol, referenceIndexes, maxBytes, currentSize) {
	const key = symbolKey(symbol);
	const outgoing = getReferenceSummary(referenceIndexes.outgoingBySymbol.get(key) || []);
	const incoming = getReferenceSummary(referenceIndexes.incomingBySymbol.get(key) || []);
	const entry = {
		name: symbol.name,
		kind: symbol.kind,
		location: symbol.location,
		...(outgoing.references.length > 0 ? { references: outgoing.references } : {}),
		...(incoming.references.length > 0 ? { referencedBy: incoming.references } : {}),
		...((outgoing.omitted + incoming.omitted) > 0
			? { omittedReferences: outgoing.omitted + incoming.omitted }
			: {}),
	};
	const hasSignature = typeof symbol.signature === 'string' && symbol.signature.length > 0;
	const variants = [
		hasSignature ? { ...entry, signature: symbol.signature } : entry,
		...(hasSignature ? [{ ...entry, signatureOmitted: true }] : []),
		{
			name: symbol.name,
			kind: symbol.kind,
			location: symbol.location,
			...(outgoing.references.length + incoming.references.length > 0
				? { omittedReferences: outgoing.omitted + incoming.omitted +
					outgoing.references.length + incoming.references.length }
				: {}),
			...(hasSignature ? { signatureOmitted: true } : {}),
		},
	];

	for (const variant of variants) {
		const variantSize = Buffer.byteLength(JSON.stringify(variant), 'utf8') +
			(fileEntry.symbols.length > 0 ? 1 : 0);
		fileEntry.symbols.push(variant);
		const previousCount = map.omitted.symbols;
		const nextSize = updateOmittedCount(
			map,
			'symbols',
			Math.max(0, previousCount - 1),
			currentSize + variantSize,
		);
		if (nextSize <= maxBytes) {
			return nextSize;
		}
		map.omitted.symbols = previousCount;
		fileEntry.symbols.pop();
	}
	return currentSize;
}

function renderRepositoryMap(ranking, parsedFiles, options = {}) {
	if (
		!ranking || !Array.isArray(ranking.files) ||
		!Array.isArray(ranking.symbols) || !Array.isArray(ranking.edges) ||
		!Array.isArray(parsedFiles)
	) {
		throw new TypeError('ranking and parsedFiles must contain repository-map arrays.');
	}
	const maxBytes = options.maxBytes === undefined
		? MAX_RENDERED_MAP_BYTES
		: options.maxBytes;
	if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) {
		throw new RangeError('maxBytes must be a positive safe integer.');
	}

	const sourceFiles = new Map(parsedFiles
		.filter((file) => file && normalizeRelativePath(file.path))
		.map((file) => [normalizeRelativePath(file.path), file]));

	const map = createMap();
	const relevantFiles = ranking.files.filter((file) => file.score > 0);
	const selectedFiles = relevantFiles.length > 0 ? relevantFiles : ranking.files;
	const selectedPaths = new Set(selectedFiles
		.map((file) => normalizeRelativePath(file.path))
		.filter(Boolean));
	const possibleRelationshipCount = ranking.edges
		.filter((edge) =>
			edge.evidence === 'inferred' &&
			selectedPaths.has(normalizeRelativePath(edge.from.path)) &&
			selectedPaths.has(normalizeRelativePath(edge.to.path)))
		.length;
	map.omitted.files = ranking.files.length;
	map.omitted.symbols = ranking.symbols.length;
	map.omitted.relationships = possibleRelationshipCount;
	let mapByteLength = serialize(map).byteLength;
	if (mapByteLength > maxBytes) {
		throw new RangeError('maxBytes is too small for the empty repository map.');
	}

	for (const rankedFile of selectedFiles) {
		const filePath = normalizeRelativePath(rankedFile.path);
		if (!filePath) {
			continue;
		}
		const sourceFile = sourceFiles.get(filePath);
		const fileEntry = {
			path: filePath,
			...(sourceFile && sourceFile.status !== 'parsed'
				? { status: sourceFile.status }
				: {}),
			symbols: [],
		};
		if (sourceFile && sourceFile.status === 'unsupported') {
			fileEntry.outline = 'No symbol parser available; inspect this file directly.';
		}
		const fileSize = Buffer.byteLength(JSON.stringify(fileEntry), 'utf8') +
			(map.files.length > 0 ? 1 : 0);
		map.files.push(fileEntry);
		const previousCount = map.omitted.files;
		const nextSize = updateOmittedCount(
			map,
			'files',
			Math.max(0, previousCount - 1),
			mapByteLength + fileSize,
		);
		if (nextSize > maxBytes) {
			map.omitted.files = previousCount;
			map.files.pop();
			continue;
		}
		mapByteLength = nextSize;
	}

	const fileEntriesByPath = new Map(map.files.map((file) => [file.path, file]));
	const referenceIndexes = createReferenceIndexes(ranking.edges);
	for (const symbol of ranking.symbols) {
		const filePath = normalizeRelativePath(symbol.path);
		const fileEntry = fileEntriesByPath.get(filePath);
		if (!fileEntry || !isValidLocation(symbol.location) ||
			typeof symbol.name !== 'string' || typeof symbol.kind !== 'string') {
			continue;
		}
		mapByteLength = addSymbolEntry(
			map,
			fileEntry,
			symbol,
			referenceIndexes,
			maxBytes,
			mapByteLength,
		);
	}

	for (const fileEntry of map.files) {
		const fileReferences = referenceIndexes.byFile.get(fileEntry.path) || [];
		if (fileReferences.length === 0) {
			continue;
		}
		const previousSize = Buffer.byteLength(JSON.stringify(fileEntry), 'utf8');
		fileEntry.references = fileReferences.slice(0, MAX_REFERENCES_PER_SYMBOL);
		if (fileReferences.length > MAX_REFERENCES_PER_SYMBOL) {
			fileEntry.omittedReferences = fileReferences.length - MAX_REFERENCES_PER_SYMBOL;
		}
		const nextSize = mapByteLength +
			Buffer.byteLength(JSON.stringify(fileEntry), 'utf8') -
			previousSize;
		if (nextSize > maxBytes) {
			delete fileEntry.references;
			delete fileEntry.omittedReferences;
			fileEntry.omittedReferences = fileReferences.length;
			const omissionSize = mapByteLength +
				Buffer.byteLength(JSON.stringify(fileEntry), 'utf8') -
				previousSize;
			if (omissionSize <= maxBytes) {
				mapByteLength = omissionSize;
			} else {
				delete fileEntry.omittedReferences;
			}
		} else {
			mapByteLength = nextSize;
		}
	}

	const includedPaths = new Set(map.files.map((file) => file.path));
	const relationships = ranking.edges
		.filter((edge) =>
			edge.evidence === 'inferred' &&
			normalizeRelativePath(edge.from.path) &&
			normalizeRelativePath(edge.to.path) &&
			includedPaths.has(normalizeRelativePath(edge.from.path)) &&
			includedPaths.has(normalizeRelativePath(edge.to.path)))
		.map((edge) => ({
			from: normalizeRelativePath(edge.from.path),
			to: normalizeRelativePath(edge.to.path),
			basis: 'symbol-reference',
			count: Number.isSafeInteger(edge.count) ? edge.count : 1,
		}))
		.sort((left, right) =>
			compareText(left.from, right.from) || compareText(left.to, right.to));
	for (const relationship of relationships) {
		const relationshipSize = Buffer.byteLength(JSON.stringify(relationship), 'utf8') +
			(map.inferredFileLinks.length > 0 ? 1 : 0);
		map.inferredFileLinks.push(relationship);
		const previousCount = map.omitted.relationships;
		const nextSize = updateOmittedCount(
			map,
			'relationships',
			Math.max(0, previousCount - 1),
			mapByteLength + relationshipSize,
		);
		if (nextSize <= maxBytes) {
			mapByteLength = nextSize;
		} else {
			map.omitted.relationships = previousCount;
			map.inferredFileLinks.pop();
		}
	}

	const rendered = serialize(map);
	if (rendered.byteLength !== mapByteLength) {
		throw new Error('Repository map size accounting is inconsistent.');
	}
	if (rendered.byteLength > maxBytes) {
		throw new Error('Repository map exceeded its configured size limit.');
	}
	return {
		text: rendered.text,
		byteLength: rendered.byteLength,
		includedFiles: map.files.length,
		omittedFiles: map.omitted.files,
		includedSymbols: map.files.reduce((total, file) => total + file.symbols.length, 0),
		omittedSymbols: map.omitted.symbols,
	};
}

module.exports = {
	MAX_RENDERED_MAP_BYTES,
	renderRepositoryMap,
};
