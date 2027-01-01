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

function sameSymbol(left, right) {
	return left.path === right.path &&
		left.name === right.name &&
		left.kind === right.kind &&
		left.location.start === right.location.start &&
		left.location.end === right.location.end;
}

function buildReference(symbol, edge, outgoing) {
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

function getSymbolReferences(symbol, edges, outgoing) {
	return edges
		.filter((edge) => {
			if (edge.evidence !== 'direct' || !edge.reference ||
				!isValidLocation(edge.reference.location) ||
				!normalizeRelativePath((outgoing ? edge.to : edge.from).path)) {
				return false;
			}
			const endpoint = outgoing ? edge.from : edge.to;
			return endpoint.type === 'symbol' && sameSymbol(symbol, endpoint);
		})
		.map((edge) => buildReference(symbol, edge, outgoing))
		.sort((left, right) =>
			left.location.start - right.location.start ||
			compareText(left.path, right.path) ||
			compareText(left.symbol || '', right.symbol || ''));
}

function getReferenceSummary(references) {
	const selected = references.slice(0, MAX_REFERENCES_PER_SYMBOL);
	return {
		references: selected,
		omitted: references.length - selected.length,
	};
}

function getFileReferences(filePath, edges) {
	return edges
		.filter((edge) =>
			edge.evidence === 'direct' &&
			edge.from.type === 'file' &&
			edge.from.path === filePath &&
			edge.reference &&
			isValidLocation(edge.reference.location) &&
			normalizeRelativePath(edge.to.path))
		.map((edge) => ({
			name: edge.reference.name,
			location: edge.reference.location,
			evidence: 'source-reference',
			path: normalizeRelativePath(edge.to.path),
			...(edge.to.type === 'symbol' ? { symbol: edge.to.name } : {}),
			...(edge.to.location ? { targetLocation: edge.to.location } : {}),
		}))
		.sort((left, right) =>
			left.location.start - right.location.start ||
			compareText(left.path, right.path) ||
			compareText(left.symbol || '', right.symbol || ''));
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

function fitsBudget(map, maxBytes) {
	return serialize(map).byteLength <= maxBytes;
}

function addSymbolEntry(map, symbol, edges, maxBytes) {
	const outgoing = getReferenceSummary(getSymbolReferences(symbol, edges, true));
	const incoming = getReferenceSummary(getSymbolReferences(symbol, edges, false));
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
		map.files[map.files.length - 1].symbols.push(variant);
		if (fitsBudget(map, maxBytes)) {
			map.omitted.symbols = Math.max(0, map.omitted.symbols - 1);
			return true;
		}
		map.files[map.files.length - 1].symbols.pop();
	}
	return false;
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
	const symbolsByPath = new Map();
	for (const symbol of ranking.symbols) {
		const normalizedPath = normalizeRelativePath(symbol.path);
		if (!normalizedPath || typeof symbol.name !== 'string' ||
			typeof symbol.kind !== 'string' || !isValidLocation(symbol.location)) {
			continue;
		}
		if (!symbolsByPath.has(normalizedPath)) {
			symbolsByPath.set(normalizedPath, []);
		}
		symbolsByPath.get(normalizedPath).push({ ...symbol, path: normalizedPath });
	}

	const map = createMap();
	map.omitted.files = ranking.files.length;
	map.omitted.symbols = ranking.symbols.length;
	const minimum = serialize(map);
	if (minimum.byteLength > maxBytes) {
		throw new RangeError('maxBytes is too small for the empty repository map.');
	}

	for (const rankedFile of ranking.files) {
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
		map.files.push(fileEntry);
		if (!fitsBudget(map, maxBytes)) {
			map.files.pop();
			continue;
		}
		map.omitted.files = Math.max(0, map.omitted.files - 1);
		const fileReferences = getFileReferences(filePath, ranking.edges);
		if (fileReferences.length > 0) {
			fileEntry.references = fileReferences.slice(0, MAX_REFERENCES_PER_SYMBOL);
			if (fileReferences.length > MAX_REFERENCES_PER_SYMBOL) {
				fileEntry.omittedReferences = fileReferences.length - MAX_REFERENCES_PER_SYMBOL;
			}
			if (!fitsBudget(map, maxBytes)) {
				delete fileEntry.references;
				fileEntry.omittedReferences = fileReferences.length;
				if (!fitsBudget(map, maxBytes)) {
					delete fileEntry.omittedReferences;
				}
			}
		}
		for (const symbol of symbolsByPath.get(filePath) || []) {
			addSymbolEntry(map, symbol, ranking.edges, maxBytes);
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
	map.omitted.relationships = relationships.length;
	for (const relationship of relationships) {
		map.inferredFileLinks.push(relationship);
		if (fitsBudget(map, maxBytes)) {
			map.omitted.relationships -= 1;
		} else {
			map.inferredFileLinks.pop();
		}
	}

	const rendered = serialize(map);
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
