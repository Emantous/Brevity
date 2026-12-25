const crypto = require('node:crypto');
const fs = require('node:fs');
const fsPromises = require('node:fs/promises');
const path = require('node:path');
const TreeSitter = require('@vscode/tree-sitter-wasm');
const treeSitterPackage = require('@vscode/tree-sitter-wasm/package.json');
const { discoverSourceFiles } = require('./fileDiscovery');
const { openRepositoryMapCache } = require('./cache');

const WASM_DIRECTORY = path.dirname(require.resolve('@vscode/tree-sitter-wasm'));
const SAFE_CACHE_ERROR_CODES = new Set([
	'EACCES',
	'EBUSY',
	'EEXIST',
	'EINVAL',
	'EIO',
	'EISDIR',
	'ELOOP',
	'EMFILE',
	'ENFILE',
	'ENODEV',
	'ENOENT',
	'ENOSPC',
	'ENOTDIR',
	'ENOTEMPTY',
	'EPERM',
	'EROFS',
]);
const PARSER_FINGERPRINT = crypto.createHash('sha256')
	.update(`tree-sitter-wasm:${treeSitterPackage.version}\0`)
	.update(fs.readFileSync(__filename))
	.digest('hex');
const MAX_SIGNATURE_LENGTH = 200;
const MAX_CONTEXT_LENGTH = 160;
const LANGUAGE_BY_EXTENSION = new Map([
	['.cjs', 'javascript'],
	['.js', 'javascript'],
	['.jsx', 'javascript'],
	['.mjs', 'javascript'],
	['.cts', 'typescript'],
	['.mts', 'typescript'],
	['.ts', 'typescript'],
	['.tsx', 'tsx'],
	['.py', 'python'],
	['.pyi', 'python'],
]);
const DECLARATION_KINDS = new Map([
	['class_declaration', 'class'],
	['class_definition', 'class'],
	['enum_declaration', 'enum'],
	['function_declaration', 'function'],
	['function_definition', 'function'],
	['generator_function_declaration', 'function'],
	['interface_declaration', 'interface'],
	['method_definition', 'method'],
	['type_alias_declaration', 'type'],
]);
const BINDING_PATTERN_TYPES = new Set([
	'array_pattern',
	'list_pattern',
	'object_pattern',
	'pattern_list',
	'parenthesized_list_splat',
	'rest_pattern',
	'tuple_pattern',
]);
const DEFINITION_IDENTIFIER_TYPES = new Set(['identifier', 'type_identifier']);
const NON_REFERENCE_FIELDS = new Set(['attribute', 'key', 'name', 'property']);
const PARAMETER_NODE_TYPES = new Set([
	'default_parameter',
	'formal_parameters',
	'optional_parameter',
	'parameters',
	'required_parameter',
	'rest_parameter',
	'typed_default_parameter',
	'typed_parameter',
]);

function getSafeCacheErrorCode(error) {
	return error && typeof error.code === 'string' && SAFE_CACHE_ERROR_CODES.has(error.code)
		? error.code
		: 'unknown';
}

let parserInitialization;
const languagePromises = new Map();

function initializeParser() {
	if (!parserInitialization) {
		parserInitialization = TreeSitter.Parser.init({
			locateFile: (file) => path.join(WASM_DIRECTORY, file),
		});
	}
	return parserInitialization;
}

async function loadLanguage(languageName) {
	if (!languagePromises.has(languageName)) {
		languagePromises.set(
			languageName,
			initializeParser().then(() => TreeSitter.Language.load(
				path.join(WASM_DIRECTORY, `tree-sitter-${languageName}.wasm`),
			)),
		);
	}
	return languagePromises.get(languageName);
}

function lineRange(node) {
	const start = node.startPosition;
	const end = node.endPosition;
	return {
		start: start.row + 1,
		end: end.row > start.row && end.column === 0 ? end.row : end.row + 1,
	};
}

function compactText(text, maximumLength) {
	const normalized = text.replace(/\s+/g, ' ').trim();
	if (normalized.length <= maximumLength) {
		return normalized;
	}
	return `${normalized.slice(0, maximumLength - 1)}…`;
}

function nodeText(source, node) {
	return source.slice(node.startIndex, node.endIndex);
}

function isIdentifier(node) {
	return DEFINITION_IDENTIFIER_TYPES.has(node.type);
}

function addBindingIdentifiers(node, output) {
	if (!node) {
		return;
	}
	if (isIdentifier(node) || node.type === 'shorthand_property_identifier_pattern') {
		output.push(node);
		return;
	}

	if (node.type === 'pair_pattern') {
		addBindingIdentifiers(node.childForFieldName('value'), output);
		return;
	}
	if (node.type === 'assignment_pattern') {
		addBindingIdentifiers(node.childForFieldName('left'), output);
		return;
	}
	if (
		node.type === 'as_pattern' ||
		node.type === 'aliased_pattern'
	) {
		const alias = node.childForFieldName('alias');
		if (alias) {
			addBindingIdentifiers(alias, output);
			return;
		}
	}
	if (BINDING_PATTERN_TYPES.has(node.type)) {
		for (const child of node.namedChildren) {
			addBindingIdentifiers(child, output);
		}
	}
}

function collectParameterIdentifiers(node, output) {
	if (node.type === 'type' || node.type === 'type_annotation') {
		return;
	}
	if (PARAMETER_NODE_TYPES.has(node.type) && node.type !== 'parameters' &&
		node.type !== 'formal_parameters') {
		const binding = node.childForFieldName('pattern') ||
			node.childForFieldName('name') ||
			node.childForFieldName('left');
		if (binding) {
			addBindingIdentifiers(binding, output);
			return;
		}
	}
	if (isIdentifier(node)) {
		output.push(node);
		return;
	}
	for (const child of node.namedChildren) {
		collectParameterIdentifiers(child, output);
	}
}

function getDeclarationNode(node) {
	if (node.type !== 'variable_declarator') {
		return node;
	}
	return node.parent && node.parent.type === 'lexical_declaration'
		? node.parent
		: node;
}

function getSignature(source, node) {
	const body = node.childForFieldName('body');
	const endIndex = body ? body.startIndex : node.endIndex;
	return compactText(source.slice(node.startIndex, endIndex), MAX_SIGNATURE_LENGTH);
}

function collectDefinitions(root, source, language) {
	const definitions = [];
	const excludedIdentifiers = new Set();
	const stack = [root];

	while (stack.length > 0) {
		const node = stack.pop();
		const kind = DECLARATION_KINDS.get(node.type);
		if (kind) {
			const name = node.childForFieldName('name');
			if (name && (isIdentifier(name) || name.type === 'property_identifier')) {
				excludedIdentifiers.add(name.startIndex);
				definitions.push({
					name: nodeText(source, name),
					kind,
					node,
					signatureNode: node,
				});
			}
		} else if (node.type === 'variable_declarator') {
			const names = [];
			addBindingIdentifiers(node.childForFieldName('name'), names);
			for (const name of names) {
				excludedIdentifiers.add(name.startIndex);
				definitions.push({
					name: nodeText(source, name),
					kind: 'variable',
					node,
					signatureNode: getDeclarationNode(node),
				});
			}
		} else if (language === 'python' && node.type === 'assignment') {
			const names = [];
			addBindingIdentifiers(node.childForFieldName('left'), names);
			for (const name of names) {
				excludedIdentifiers.add(name.startIndex);
				definitions.push({
					name: nodeText(source, name),
					kind: 'variable',
					node: name,
					signatureNode: node,
				});
			}
		}
		if (node.type === 'formal_parameters' || node.type === 'parameters') {
			const parameterNames = [];
			collectParameterIdentifiers(node, parameterNames);
			for (const name of parameterNames) {
				excludedIdentifiers.add(name.startIndex);
			}
		}

		for (let index = node.namedChildCount - 1; index >= 0; index -= 1) {
			stack.push(node.namedChild(index));
		}
	}

	return { definitions, excludedIdentifiers };
}

function getFieldName(parent, child) {
	let low = 0;
	let high = parent.namedChildCount - 1;
	while (low <= high) {
		const index = Math.floor((low + high) / 2);
		const candidate = parent.namedChild(index);
		if (candidate.startIndex < child.startIndex) {
			low = index + 1;
		} else if (candidate.startIndex > child.startIndex) {
			high = index - 1;
		} else {
			return candidate.endIndex === child.endIndex && candidate.type === child.type
				? parent.fieldNameForNamedChild(index)
				: null;
		}
	}
	return null;
}

function isReferenceIdentifier(node, excludedIdentifiers) {
	if (!isIdentifier(node) || excludedIdentifiers.has(node.startIndex)) {
		return false;
	}

	let child = node;
	let parent = node.parent;
	while (parent) {
		const fieldName = getFieldName(parent, child);
		if (fieldName && NON_REFERENCE_FIELDS.has(fieldName)) {
			return false;
		}
		if (
			parent.type === 'method_definition' ||
			parent.type === 'function_declaration' ||
			parent.type === 'function_definition' ||
			parent.type === 'generator_function_declaration' ||
			parent.type === 'class_declaration' ||
			parent.type === 'class_definition' ||
			parent.type === 'interface_declaration' ||
			parent.type === 'type_alias_declaration' ||
			parent.type === 'enum_declaration'
		) {
			if (fieldName === 'name') {
				return false;
			}
		}
		child = parent;
		parent = parent.parent;
	}
	return true;
}

function collectReferences(root, source, excludedIdentifiers) {
	const references = [];
	const stack = [root];

	while (stack.length > 0) {
		const node = stack.pop();
		if (isReferenceIdentifier(node, excludedIdentifiers)) {
			const position = node.startPosition;
			const lineStart = source.lastIndexOf('\n', node.startIndex - 1) + 1;
			const lineEndIndex = source.indexOf('\n', node.endIndex);
			const lineEnd = lineEndIndex === -1 ? source.length : lineEndIndex;
			references.push({
				name: nodeText(source, node),
				kind: node.type === 'type_identifier' ? 'type' : 'identifier',
				location: {
					start: position.row + 1,
					end: position.row + 1,
				},
				context: compactText(source.slice(lineStart, lineEnd), MAX_CONTEXT_LENGTH),
				column: position.column + 1,
			});
		}

		for (let index = node.namedChildCount - 1; index >= 0; index -= 1) {
			stack.push(node.namedChild(index));
		}
	}
	return references;
}

function findFirstParseError(root) {
	const stack = [root];
	while (stack.length > 0) {
		const node = stack.pop();
		if (node.isError || node.isMissing) {
			return {
				kind: node.isMissing ? 'missing-node' : 'syntax-error',
				line: node.startPosition.row + 1,
				column: node.startPosition.column + 1,
			};
		}
		for (let index = node.childCount - 1; index >= 0; index -= 1) {
			const child = node.child(index);
			if (child) {
				stack.push(child);
			}
		}
	}
	return { kind: 'parser-error', line: null, column: null };
}

function toRelativePath(relativePath) {
	return relativePath.split(path.sep).join('/');
}

async function parseSourceFile(file, languageName, source) {
	const result = {
		path: toRelativePath(file.relativePath),
		language: languageName,
		status: 'parsed',
		symbols: [],
		references: [],
	};
	const language = await loadLanguage(languageName);
	const parser = new TreeSitter.Parser();
	parser.setLanguage(language);
	let tree;
	try {
		tree = parser.parse(source);
		if (!tree) {
			result.status = 'parse-error';
			result.error = { kind: 'parser-error', line: null, column: null };
			return result;
		}
		if (tree.rootNode.hasError) {
			result.status = 'parse-error';
			result.error = findFirstParseError(tree.rootNode);
			return result;
		}

		const { definitions, excludedIdentifiers } = collectDefinitions(
			tree.rootNode,
			source,
			languageName === 'python' ? 'python' : 'javascript',
		);
		result.symbols = definitions
			.map(({ name, kind, node, signatureNode }) => ({
				path: result.path,
				name,
				kind,
				location: lineRange(node),
				signature: getSignature(source, signatureNode),
			}))
			.sort((left, right) =>
				left.location.start - right.location.start ||
				left.name.localeCompare(right.name) ||
				left.kind.localeCompare(right.kind));
		result.references = collectReferences(tree.rootNode, source, excludedIdentifiers)
			.map((reference) => ({
				path: result.path,
				...reference,
			}))
			.sort((left, right) =>
				left.location.start - right.location.start ||
				left.column - right.column ||
				left.name.localeCompare(right.name));
		return result;
	} finally {
		if (tree) {
			tree.delete();
		}
		parser.delete();
	}
}

async function parseDiscoveredFile(file, languageName, fileSystem) {
	let source;
	try {
		source = await fileSystem.readFile(file.path, 'utf8');
	} catch (error) {
		return {
			path: toRelativePath(file.relativePath),
			language: languageName,
			status: 'read-error',
			error: { code: error.code || 'READ_ERROR' },
			symbols: [],
			references: [],
		};
	}
	return parseSourceFile(file, languageName, source);
}

async function extractRepositoryMap(workspaceFolders, options = {}) {
	const {
		fileSystem = fsPromises,
		maxFileBytes,
		excludePatterns,
		storageDirectory,
	} = options;
	const discoveryOptions = { fileSystem };
	if (maxFileBytes !== undefined) {
		discoveryOptions.maxFileBytes = maxFileBytes;
	}
	if (excludePatterns !== undefined) {
		discoveryOptions.excludePatterns = excludePatterns;
	}

	const discovery = await discoverSourceFiles(workspaceFolders, discoveryOptions);
	const cacheByRoot = new Map();
	const cachesByIdentity = new Map();
	if (storageDirectory) {
		for (const folder of workspaceFolders) {
			const root = path.resolve(folder.uri.fsPath);
			try {
				let cache = await openRepositoryMapCache({
					storageDirectory,
					workspaceRoot: root,
					parserFingerprint: PARSER_FINGERPRINT,
					fileSystem,
				});
				if (cachesByIdentity.has(cache.workspaceIdentity)) {
					cache = cachesByIdentity.get(cache.workspaceIdentity);
				} else {
					cachesByIdentity.set(cache.workspaceIdentity, cache);
				}
				cacheByRoot.set(root, cache);
			} catch (error) {
				console.error(
					`[Brevity] Repository map cache open failed (code: ${getSafeCacheErrorCode(error)}).`,
				);
			}
		}
	}
	const activePathsByCache = new Map();
	for (const file of discovery.files) {
		const cache = cacheByRoot.get(path.resolve(file.root));
		if (!cache) {
			continue;
		}
		if (!activePathsByCache.has(cache)) {
			activePathsByCache.set(cache, new Set());
		}
		activePathsByCache.get(cache).add(toRelativePath(file.relativePath));
	}
	for (const cache of cachesByIdentity.values()) {
		if (cache.recoveryReason) {
			console.error(
				`[Brevity] Repository map cache was invalidated (${cache.recoveryReason}); rebuilding it.`,
			);
		}
		cache.retain(activePathsByCache.get(cache) || []);
	}

	const files = [];
	for (const file of discovery.files) {
		const extension = path.extname(file.relativePath).toLowerCase();
		const languageName = LANGUAGE_BY_EXTENSION.get(extension);
		const cache = cacheByRoot.get(path.resolve(file.root));
		if (!languageName) {
			const unsupported = {
				path: toRelativePath(file.relativePath),
				status: 'unsupported',
				symbols: [],
				references: [],
			};
			if (!cache) {
				files.push(unsupported);
				continue;
			}
			let content;
			try {
				content = await fileSystem.readFile(file.path);
			} catch (error) {
				files.push({
					...unsupported,
					status: 'read-error',
					error: { code: error.code || 'READ_ERROR' },
				});
				continue;
			}
			files.push(await cache.getOrParse(
				unsupported.path,
				content,
				async () => unsupported,
			));
			continue;
		}
		if (!cache) {
			files.push(await parseDiscoveredFile(file, languageName, fileSystem));
			continue;
		}
		let content;
		try {
			content = await fileSystem.readFile(file.path);
		} catch (error) {
			files.push({
				path: toRelativePath(file.relativePath),
				language: languageName,
				status: 'read-error',
				error: { code: error.code || 'READ_ERROR' },
				symbols: [],
				references: [],
			});
			continue;
		}
		files.push(await cache.getOrParse(
			toRelativePath(file.relativePath),
			content,
			async () => parseSourceFile(file, languageName, Buffer.from(content).toString('utf8')),
		));
	}
	await Promise.all([...cachesByIdentity.values()].map(async (cache) => {
		try {
			await cache.save();
		} catch (error) {
			console.error(
				`[Brevity] Repository map cache save failed (code: ${getSafeCacheErrorCode(error)}).`,
			);
		}
	}));

	files.sort((left, right) =>
		left.path < right.path ? -1 : left.path > right.path ? 1 : 0);
	return {
		files,
		skippedByReason: discovery.skippedByReason,
	};
}

module.exports = {
	extractRepositoryMap,
};
