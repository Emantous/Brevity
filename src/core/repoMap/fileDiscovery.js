const fsPromises = require('node:fs/promises');
const path = require('node:path');
const ignore = require('ignore');
const { minimatch } = require('minimatch');

const DEFAULT_MAX_SOURCE_FILE_BYTES = 1024 * 1024;
const DIRECTORY_EXCLUDES = new Set([
	'.git',
	'.hg',
	'.svn',
	'.next',
	'.nuxt',
	'.venv',
	'__pycache__',
	'bin',
	'build',
	'coverage',
	'dist',
	'node_modules',
	'obj',
	'out',
	'target',
	'vendor',
	'venv',
]);
const SOURCE_EXTENSIONS = new Set([
	'.bash',
	'.c',
	'.cc',
	'.clj',
	'.cljs',
	'.cljc',
	'.cpp',
	'.cs',
	'.css',
	'.cjs',
	'.cts',
	'.cxx',
	'.dart',
	'.ex',
	'.exs',
	'.fs',
	'.fsx',
	'.go',
	'.graphql',
	'.gql',
	'.h',
	'.hpp',
	'.hs',
	'.html',
	'.java',
	'.jl',
	'.js',
	'.jsx',
	'.json',
	'.jsonc',
	'.kt',
	'.kts',
	'.lua',
	'.m',
	'.mdx',
	'.ml',
	'.mli',
	'.mm',
	'.mjs',
	'.mts',
	'.php',
	'.pl',
	'.pm',
	'.ps1',
	'.py',
	'.pyi',
	'.r',
	'.rb',
	'.rs',
	'.sass',
	'.scala',
	'.scss',
	'.sh',
	'.sql',
	'.svelte',
	'.swift',
	'.toml',
	'.ts',
	'.tsx',
	'.vue',
	'.xml',
	'.yaml',
	'.yml',
	'.zsh',
]);
const CREDENTIAL_FILE_NAMES = new Set([
	'.env',
	'credentials',
	'id_dsa',
	'id_ecdsa',
	'id_ed25519',
	'id_rsa',
	'secrets',
]);
const CREDENTIAL_EXTENSIONS = new Set([
	'.jks',
	'.key',
	'.keystore',
	'.p12',
	'.pfx',
	'.pem',
]);

function normalizeExcludePatterns(patterns) {
	if (Array.isArray(patterns)) {
		return patterns;
	}
	if (patterns && typeof patterns === 'object') {
		return Object.entries(patterns)
			.filter(([, enabled]) => enabled === true)
			.map(([pattern]) => pattern);
	}
	return [];
}

function comparePaths(left, right) {
	if (left === right) {
		return 0;
	}
	return left < right ? -1 : 1;
}

function incrementReason(skippedByReason, reason) {
	skippedByReason[reason] = (skippedByReason[reason] || 0) + 1;
}

function isWithinRoot(root, candidate) {
	const relativePath = path.relative(root, candidate);
	return relativePath !== '' &&
		relativePath !== '..' &&
		!relativePath.startsWith(`..${path.sep}`) &&
		!path.isAbsolute(relativePath);
}

function isGitIgnored(relativePath, isDirectory, rules) {
	let ignored = false;

	for (const rule of rules) {
		const rulePath = path.relative(rule.relativeDirectory, relativePath)
			.split(path.sep)
			.join('/');
		const result = rule.matcher.test(rulePath + (isDirectory ? '/' : ''));
		if (result.ignored) {
			ignored = true;
		} else if (result.unignored) {
			ignored = false;
		}
	}

	return ignored;
}

function isExcludedByPattern(relativePath, isDirectory, patterns) {
	const normalizedPath = relativePath.split(path.sep).join('/');
	const candidate = normalizedPath + (isDirectory ? '/' : '');
	return patterns.some((pattern) =>
		minimatch(candidate, pattern, { dot: true }) ||
		(isDirectory && minimatch(normalizedPath, pattern, { dot: true })));
}

function getFileSkipReason(relativePath, maxFileBytes, stat) {
	const segments = relativePath.split(path.sep);
	if (segments.some((segment) => DIRECTORY_EXCLUDES.has(segment.toLowerCase()))) {
		return 'excluded-directory';
	}

	const basename = path.basename(relativePath).toLowerCase();
	const extension = path.extname(basename);
	if (
		CREDENTIAL_FILE_NAMES.has(basename) ||
		[...CREDENTIAL_FILE_NAMES].some((name) => basename.startsWith(`${name}.`)) ||
		CREDENTIAL_EXTENSIONS.has(extension)
	) {
		return 'credential-file';
	}
	if (
		/\.(?:min\.(?:js|css)|generated\.[^.]+)$/i.test(basename) ||
		!SOURCE_EXTENSIONS.has(extension)
	) {
		return 'unsupported-file';
	}
	if (!stat.isFile()) {
		return 'not-regular-file';
	}
	if (stat.size > maxFileBytes) {
		return 'oversized-file';
	}
	return null;
}

async function readIgnoreRules(directory, relativeDirectory, fileSystem) {
	const filePath = path.join(directory, '.gitignore');
	let contents;
	try {
		contents = await fileSystem.readFile(filePath, 'utf8');
	} catch (error) {
		if (error.code === 'ENOENT') {
			return null;
		}
		throw error;
	}

	return {
		relativeDirectory,
		matcher: ignore().add(contents),
	};
}

async function getSafeRealPath(filePath, fileSystem, skippedByReason, reason) {
	try {
		return await fileSystem.realpath(filePath);
	} catch (error) {
		if (['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM'].includes(error.code)) {
			incrementReason(skippedByReason, reason);
			return null;
		}
		throw error;
	}
}

async function walkDirectory({
	root,
	realRoot,
	directory,
	relativeDirectory,
	isWorkspaceRoot,
	parentRules,
	fileSystem,
	maxFileBytes,
	excludePatterns,
	files,
	skippedByReason,
}) {
	if (!isWorkspaceRoot) {
		let stat;
		try {
			stat = await fileSystem.lstat(directory);
		} catch (error) {
			if (['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM'].includes(error.code)) {
				incrementReason(skippedByReason, 'unavailable-directory');
				return;
			}
			throw error;
		}
		if (stat.isSymbolicLink() || !stat.isDirectory()) {
			incrementReason(skippedByReason, stat.isSymbolicLink() ? 'symlink' : 'unavailable-directory');
			return;
		}
		const realPath = await getSafeRealPath(
			directory,
			fileSystem,
			skippedByReason,
			'unavailable-directory',
		);
		if (!realPath) {
			return;
		}
		if (!isWithinRoot(realRoot, realPath)) {
			incrementReason(skippedByReason, 'outside-workspace');
			return;
		}
	}

	const localRule = await readIgnoreRules(directory, relativeDirectory, fileSystem);
	const rules = localRule ? [...parentRules, localRule] : parentRules;
	let entries;
	try {
		entries = await fileSystem.readdir(directory, { withFileTypes: true });
	} catch (error) {
		if (['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM'].includes(error.code)) {
			incrementReason(skippedByReason, 'unavailable-directory');
			return;
		}
		throw error;
	}
	entries.sort((left, right) => comparePaths(left.name, right.name));

	for (const entry of entries) {
		if (entry.name === '.gitignore') {
			continue;
		}
		const absolutePath = path.join(directory, entry.name);
		const relativePath = path.join(relativeDirectory, entry.name);
		const isDirectory = entry.isDirectory();

		if (entry.isSymbolicLink()) {
			incrementReason(skippedByReason, 'symlink');
			continue;
		}
		if (isGitIgnored(relativePath, isDirectory, rules)) {
			incrementReason(skippedByReason, 'gitignore');
			continue;
		}
		if (isExcludedByPattern(relativePath, isDirectory, excludePatterns)) {
			incrementReason(skippedByReason, 'workspace-exclusion');
			continue;
		}
		if (isDirectory) {
			if (DIRECTORY_EXCLUDES.has(entry.name.toLowerCase())) {
				incrementReason(skippedByReason, 'excluded-directory');
				continue;
			}

			const realPath = await getSafeRealPath(
				absolutePath,
				fileSystem,
				skippedByReason,
				'unavailable-directory',
			);
			if (!realPath) {
				continue;
			}
			if (!isWithinRoot(realRoot, realPath)) {
				incrementReason(skippedByReason, 'outside-workspace');
				continue;
			}
			await walkDirectory({
				root,
				realRoot,
				directory: absolutePath,
				relativeDirectory: relativePath,
				isWorkspaceRoot: false,
				parentRules: rules,
				fileSystem,
				maxFileBytes,
				excludePatterns,
				files,
				skippedByReason,
			});
			continue;
		}

		let stat;
		try {
			stat = await fileSystem.lstat(absolutePath);
		} catch (error) {
			if (['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM'].includes(error.code)) {
				incrementReason(skippedByReason, 'unavailable-file');
				continue;
			}
			throw error;
		}
		if (stat.isSymbolicLink()) {
			incrementReason(skippedByReason, 'symlink');
			continue;
		}

		const reason = getFileSkipReason(relativePath, maxFileBytes, stat);
		if (reason) {
			incrementReason(skippedByReason, reason);
			continue;
		}

		const realPath = await getSafeRealPath(
			absolutePath,
			fileSystem,
			skippedByReason,
			'unavailable-file',
		);
		if (!realPath) {
			continue;
		}
		if (!isWithinRoot(realRoot, realPath)) {
			incrementReason(skippedByReason, 'outside-workspace');
			continue;
		}

		files.set(`${root}\0${relativePath}`, {
			root,
			path: absolutePath,
			relativePath,
		});
	}
}

async function discoverSourceFiles(workspaceFolders, {
	fileSystem = fsPromises,
	maxFileBytes = DEFAULT_MAX_SOURCE_FILE_BYTES,
	excludePatterns = [],
} = {}) {
	if (!Array.isArray(workspaceFolders)) {
		throw new TypeError('workspaceFolders must be an array.');
	}
	if (!Number.isSafeInteger(maxFileBytes) || maxFileBytes < 1) {
		throw new RangeError('maxFileBytes must be a positive safe integer.');
	}

	const files = new Map();
	const skippedByReason = {};
	const patterns = normalizeExcludePatterns(excludePatterns);

	for (const folder of workspaceFolders) {
		if (!folder || !folder.uri || !folder.uri.fsPath) {
			throw new TypeError('Each workspace folder must have a filesystem URI.');
		}
		const root = path.resolve(folder.uri.fsPath);
		const realRoot = await getSafeRealPath(
			root,
			fileSystem,
			skippedByReason,
			'unavailable-directory',
		);
		if (!realRoot) {
			continue;
		}

		await walkDirectory({
			root,
			realRoot,
			directory: root,
			relativeDirectory: '',
			isWorkspaceRoot: true,
			parentRules: [],
			fileSystem,
			maxFileBytes,
			excludePatterns: patterns,
			files,
			skippedByReason,
		});
	}

	return {
		files: [...files.values()].sort((left, right) =>
			comparePaths(left.root, right.root) ||
			comparePaths(left.relativePath, right.relativePath)),
		skippedByReason,
	};
}

module.exports = {
	DEFAULT_MAX_SOURCE_FILE_BYTES,
	discoverSourceFiles,
};
