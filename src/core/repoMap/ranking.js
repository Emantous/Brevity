const COMMON_IDENTIFIERS = new Set([
	'callback',
	'config',
	'data',
	'definition',
	'definitions',
	'error',
	'get',
	'handle',
	'index',
	'init',
	'main',
	'name',
	'options',
	'require',
	'related',
	'result',
	'run',
	'set',
	'symbol',
	'symbols',
	'type',
	'value',
]);
const IDENTIFIER_PATTERN = /[A-Za-z_$][\w$]*/g;
const MAX_RELATION_HOPS = 2;
const RELATION_DECAY = 0.45;

function compareText(left, right) {
	return left < right ? -1 : left > right ? 1 : 0;
}

function getNodeId(symbol) {
	return `${symbol.path}\0${symbol.name}\0${symbol.location.start}\0${symbol.location.end}\0${symbol.kind}`;
}

function getSymbolOrder(left, right) {
	return compareText(left.path, right.path) ||
		left.location.start - right.location.start ||
		left.location.end - right.location.end ||
		compareText(left.name, right.name) ||
		compareText(left.kind, right.kind);
}

function getTextValues(value) {
	if (typeof value === 'string') {
		return [value];
	}
	return Array.isArray(value) ? value.filter((item) => typeof item === 'string') : [];
}

function getIdentifierPenalty(name) {
	return COMMON_IDENTIFIERS.has(name.toLowerCase()) ? 0.25 : 1;
}

function collectMentions(texts) {
	const identifiers = new Set();
	const paths = new Set();

	for (const text of texts) {
		const normalized = text.replace(/\\/g, '/');
		for (const match of normalized.matchAll(IDENTIFIER_PATTERN)) {
			identifiers.add(match[0]);
		}
		paths.add(normalized);
	}

	return { identifiers, paths };
}

function pathIsMentioned(filePath, mentions) {
	const normalizedPath = filePath.replace(/\\/g, '/');
	const basename = normalizedPath.slice(normalizedPath.lastIndexOf('/') + 1);
	for (const mention of mentions) {
		if (!mention) {
			continue;
		}
		if (mention.includes(normalizedPath)) {
			return true;
		}
		if (mention.split(/[\s"'`()[\]{}:,;]/).includes(basename)) {
			return true;
		}
	}
	return false;
}

function symbolEndpoint(symbol) {
	return {
		type: 'symbol',
		path: symbol.path,
		name: symbol.name,
		kind: symbol.kind,
		location: symbol.location,
	};
}

function fileEndpoint(filePath) {
	return { type: 'file', path: filePath };
}

function buildReferenceGraph(files) {
	const symbols = files
		.flatMap((file) => file.symbols || [])
		.filter((symbol) =>
			symbol && typeof symbol.path === 'string' &&
			typeof symbol.name === 'string' &&
			symbol.location && Number.isInteger(symbol.location.start) &&
			Number.isInteger(symbol.location.end))
		.map((symbol) => ({ ...symbol, id: getNodeId(symbol) }))
		.sort(getSymbolOrder);
	const definitionsByName = new Map();
	const symbolsByPath = new Map();

	for (const symbol of symbols) {
		if (!definitionsByName.has(symbol.name)) {
			definitionsByName.set(symbol.name, []);
		}
		definitionsByName.get(symbol.name).push(symbol);
		if (!symbolsByPath.has(symbol.path)) {
			symbolsByPath.set(symbol.path, []);
		}
		symbolsByPath.get(symbol.path).push(symbol);
	}

	const edges = [];
	const fileRelations = new Map();
	for (const file of files) {
		for (const reference of file.references || []) {
			if (
				!reference || typeof reference.path !== 'string' ||
				typeof reference.name !== 'string' ||
				!reference.location || !Number.isInteger(reference.location.start)
			) {
				continue;
			}
			const candidates = definitionsByName.get(reference.name) || [];
			if (candidates.length === 0) {
				continue;
			}
			const containingSymbols = (symbolsByPath.get(reference.path) || [])
				.filter((symbol) =>
					symbol.location.start <= reference.location.start &&
					symbol.location.end >= reference.location.start)
				.sort((left, right) =>
					(left.location.end - left.location.start) -
						(right.location.end - right.location.start) ||
					getSymbolOrder(left, right));
			const source = containingSymbols.length > 0
				? symbolEndpoint(containingSymbols[0])
				: fileEndpoint(reference.path);
			const localCandidates = candidates.filter((symbol) => symbol.path === reference.path);
			const targets = localCandidates.length > 0 ? localCandidates : candidates;

			for (const target of targets) {
				if (source.type === 'symbol' && source.path === target.path &&
					source.name === target.name && source.location.start === target.location.start &&
					source.location.end === target.location.end && source.kind === target.kind) {
					continue;
				}
				edges.push({
					from: source,
					to: symbolEndpoint(target),
					evidence: 'direct',
					reference: {
						path: reference.path,
						name: reference.name,
						location: reference.location,
					},
					weight: getIdentifierPenalty(reference.name) / targets.length,
				});
				if (source.path !== target.path) {
					const relationKey = `${source.path}\0${target.path}`;
					const relation = fileRelations.get(relationKey) || {
						from: source.path,
						to: target.path,
						count: 0,
					};
					relation.count += 1;
					fileRelations.set(relationKey, relation);
				}
			}
		}
	}

	for (const relation of fileRelations.values()) {
		edges.push({
			from: fileEndpoint(relation.from),
			to: fileEndpoint(relation.to),
			evidence: 'inferred',
			derivedFrom: 'symbol-reference',
			count: relation.count,
		});
	}
	edges.sort((left, right) =>
		compareText(left.from.path, right.from.path) ||
		compareText(left.to.path, right.to.path) ||
		compareText(left.evidence, right.evidence) ||
		(left.reference?.location.start || 0) - (right.reference?.location.start || 0) ||
		compareText(left.reference?.name || '', right.reference?.name || ''));

	return { symbols, edges };
}

function addScore(scores, reasons, id, score, reason) {
	if (score <= 0) {
		return;
	}
	if (score > (scores.get(id) || 0)) {
		scores.set(id, score);
	}
	if (!reasons.has(id)) {
		reasons.set(id, new Set());
	}
	reasons.get(id).add(reason);
}

function getAdjacentNodes(edges, symbols) {
	const adjacency = new Map(symbols.map((symbol) => [symbol.id, new Map()]));
	const idByEndpoint = new Map(symbols.map((symbol) => [getNodeId(symbol), symbol.id]));

	for (const edge of edges) {
		if (edge.evidence !== 'direct' || edge.from.type !== 'symbol' ||
			edge.to.type !== 'symbol') {
			continue;
		}
		const fromId = idByEndpoint.get(getNodeId(edge.from));
		const toId = idByEndpoint.get(getNodeId(edge.to));
		if (fromId && toId && fromId !== toId) {
			const weight = edge.weight || 0;
			adjacency.get(fromId).set(
				toId,
				Math.max(adjacency.get(fromId).get(toId) || 0, weight),
			);
			adjacency.get(toId).set(
				fromId,
				Math.max(adjacency.get(toId).get(fromId) || 0, weight),
			);
		}
	}
	return adjacency;
}

function propagateScores(scores, reasons, adjacency) {
	let frontier = new Map(scores);
	for (let hop = 1; hop <= MAX_RELATION_HOPS; hop += 1) {
		const next = new Map();
		for (const [sourceId, sourceScore] of frontier) {
			const neighbors = [...(adjacency.get(sourceId) || new Map())]
				.sort(([left], [right]) => compareText(left, right));
			const totalWeight = neighbors.reduce((total, [, weight]) => total + weight, 0);
			if (totalWeight === 0) {
				continue;
			}
			for (const [targetId, weight] of neighbors) {
				const propagatedScore = sourceScore * RELATION_DECAY * weight / totalWeight;
				if (propagatedScore > (next.get(targetId) || 0)) {
					next.set(targetId, propagatedScore);
					if (!reasons.has(targetId)) {
						reasons.set(targetId, new Set());
					}
					reasons.get(targetId).add('related-by-reference');
				}
			}
		}
		for (const [id, score] of next) {
			if (score > (scores.get(id) || 0)) {
				scores.set(id, score);
			}
		}
		frontier = next;
	}
}

function rankRepositoryMap(files, task, options = {}) {
	if (!Array.isArray(files)) {
		throw new TypeError('files must be an array.');
	}

	const graph = buildReferenceGraph(files);
	const symbols = graph.symbols;
	const scores = new Map();
	const reasons = new Map();
	const texts = getTextValues(task);
	const taskMentions = collectMentions(texts);
	const contextTexts = [
		...getTextValues(options.context),
		...getTextValues(options.currentFiles),
	];
	const contextMentions = collectMentions(contextTexts);
	const filesByPath = new Map(files
		.filter((file) => file && typeof file.path === 'string')
		.map((file) => [file.path, file]));

	for (const [mentions, baseScore, label] of [
		[taskMentions, 12, 'task'],
		[contextMentions, 6, 'context'],
	]) {
		for (const identifier of mentions.identifiers) {
			const candidates = symbols.filter((symbol) => symbol.name === identifier);
			if (candidates.length === 0) {
				continue;
			}
			const candidateFiles = new Set(candidates.map((symbol) => symbol.path)).size;
			const score = baseScore * getIdentifierPenalty(identifier) /
				(Math.sqrt(candidateFiles) * candidates.length);
			for (const symbol of candidates) {
				addScore(scores, reasons, symbol.id, score, `${label}:identifier`);
			}
		}

		for (const filePath of filesByPath.keys()) {
			if (pathIsMentioned(filePath, mentions.paths)) {
				const pathScore = label === 'task' ? 8 : 4;
				for (const symbol of symbols.filter((entry) => entry.path === filePath)) {
					addScore(scores, reasons, symbol.id, pathScore, `${label}:path`);
				}
			}
		}
	}

	const adjacency = getAdjacentNodes(graph.edges, symbols);
	propagateScores(scores, reasons, adjacency);

	const rankedSymbols = symbols.map((symbol) => ({
		path: symbol.path,
		name: symbol.name,
		kind: symbol.kind,
		location: symbol.location,
		signature: symbol.signature,
		score: scores.get(symbol.id) || 0,
		matchedBy: [...(reasons.get(symbol.id) || [])].sort(compareText),
	})).sort((left, right) =>
		right.score - left.score ||
		compareText(left.path, right.path) ||
		left.location.start - right.location.start ||
		compareText(left.name, right.name) ||
		compareText(left.kind, right.kind));

	const fileScores = new Map();
	const fileReasons = new Map();
	for (const symbol of rankedSymbols) {
		const priorScore = fileScores.get(symbol.path) || 0;
		if (symbol.score > priorScore) {
			fileScores.set(symbol.path, symbol.score);
		}
		if (symbol.matchedBy.length > 0) {
			if (!fileReasons.has(symbol.path)) {
				fileReasons.set(symbol.path, new Set());
			}
			for (const reason of symbol.matchedBy) {
				fileReasons.get(symbol.path).add(reason);
			}
		}
	}
	for (const filePath of filesByPath.keys()) {
		if (!fileScores.has(filePath)) {
			fileScores.set(filePath, 0);
		}
		for (const [mentions, label, baseScore] of [
			[taskMentions, 'task', 8],
			[contextMentions, 'context', 4],
		]) {
			if (!pathIsMentioned(filePath, mentions.paths)) {
				continue;
			}
			if (baseScore > fileScores.get(filePath)) {
				fileScores.set(filePath, baseScore);
			}
			if (!fileReasons.has(filePath)) {
				fileReasons.set(filePath, new Set());
			}
			fileReasons.get(filePath).add(`${label}:path`);
		}
	}

	const rankedFiles = [...filesByPath.keys()].map((filePath) => ({
		path: filePath,
		score: fileScores.get(filePath) || 0,
		matchedBy: [...(fileReasons.get(filePath) || [])].sort(compareText),
	})).sort((left, right) =>
		right.score - left.score || compareText(left.path, right.path));

	return {
		files: rankedFiles,
		symbols: rankedSymbols,
		edges: graph.edges,
	};
}

module.exports = {
	rankRepositoryMap,
};
