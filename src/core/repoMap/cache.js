const crypto = require('node:crypto');
const fsPromises = require('node:fs/promises');
const path = require('node:path');

const REPOSITORY_MAP_CACHE_VERSION = 2;
const DEFAULT_PARSER_FINGERPRINT = 'repository-map-index-v1';
const CACHE_DIRECTORY_NAME = 'repo-map-cache';
const DIGEST_PATTERN = /^[a-f0-9]{64}$/;
const PARSE_ERROR_KINDS = new Set(['missing-node', 'parser-error', 'syntax-error']);

function normalizeRelativePath(relativePath) {
	if (typeof relativePath !== 'string' || !relativePath) {
		throw new TypeError('A non-empty relative file path is required.');
	}
	const normalizedPath = relativePath.replace(/\\/g, '/');
	if (
		normalizedPath.startsWith('/') ||
		/^[a-zA-Z]:/.test(normalizedPath) ||
		normalizedPath.split('/').some((segment) => segment === '..' || segment === '')
	) {
		throw new TypeError('The file path must stay relative to its workspace.');
	}
	return normalizedPath;
}

async function resolveWorkspaceIdentity(workspaceRoot) {
	if (typeof workspaceRoot !== 'string' || !workspaceRoot) {
		throw new TypeError('A workspace root is required.');
	}
	return path.resolve(workspaceRoot);
}

function getCacheFilePath(storageDirectory, workspaceIdentity) {
	const identityHash = crypto.createHash('sha256')
		.update(workspaceIdentity, 'utf8')
		.digest('hex');
	return path.join(storageDirectory, CACHE_DIRECTORY_NAME, `${identityHash}.json`);
}

function isObject(value) {
	return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isPositiveInteger(value) {
	return Number.isSafeInteger(value) && value > 0;
}

function isValidLocation(location) {
	return isObject(location) &&
		isPositiveInteger(location.start) &&
		isPositiveInteger(location.end) &&
		location.end >= location.start;
}

function isValidSymbol(symbol, relativePath) {
	return isObject(symbol) &&
		symbol.path === relativePath &&
		typeof symbol.name === 'string' &&
		symbol.name.length > 0 &&
		typeof symbol.kind === 'string' &&
		isValidLocation(symbol.location) &&
		typeof symbol.signature === 'string';
}

function isValidReference(reference, relativePath) {
	return isObject(reference) &&
		reference.path === relativePath &&
		typeof reference.name === 'string' &&
		reference.name.length > 0 &&
		typeof reference.kind === 'string' &&
		isValidLocation(reference.location) &&
		typeof reference.context === 'string' &&
		isPositiveInteger(reference.column);
}

function isValidFileIndex(fileIndex, relativePath) {
	if (
		!isObject(fileIndex) ||
		fileIndex.path !== relativePath ||
		!Array.isArray(fileIndex.symbols) ||
		!Array.isArray(fileIndex.references)
	) {
		return false;
	}
	if (
		fileIndex.status === 'unsupported' &&
		fileIndex.symbols.length === 0 &&
		fileIndex.references.length === 0
	) {
		return true;
	}
	if (
		!['parsed', 'parse-error'].includes(fileIndex.status) ||
		typeof fileIndex.language !== 'string' ||
		fileIndex.language.length === 0 ||
		!fileIndex.symbols.every((symbol) => isValidSymbol(symbol, relativePath)) ||
		!fileIndex.references.every((reference) => isValidReference(reference, relativePath))
	) {
		return false;
	}
	if (fileIndex.status === 'parse-error') {
		const error = fileIndex.error;
		if (
			fileIndex.symbols.length !== 0 ||
			fileIndex.references.length !== 0 ||
			!isObject(error) ||
			Object.keys(error).length !== 3 ||
			!Object.hasOwn(error, 'kind') ||
			!Object.hasOwn(error, 'line') ||
			!Object.hasOwn(error, 'column') ||
			!PARSE_ERROR_KINDS.has(error.kind)
		) {
			return false;
		}
		if (error.kind === 'parser-error') {
			return error.line === null && error.column === null;
		}
		return isPositiveInteger(error.line) && isPositiveInteger(error.column);
	}
	return true;
}

function cloneIndex(index) {
	return JSON.parse(JSON.stringify(index));
}

function parseCache(value, workspaceIdentity, parserFingerprint) {
	if (!isObject(value)) {
		return { records: null, corrupt: true };
	}
	if (
		value.version !== REPOSITORY_MAP_CACHE_VERSION ||
		value.workspaceIdentity !== workspaceIdentity ||
		value.parserFingerprint !== parserFingerprint
	) {
		return { records: null, corrupt: false };
	}
	if (!isObject(value.records)) {
		return { records: null, corrupt: true };
	}

	const records = new Map();
	for (const [rawPath, record] of Object.entries(value.records)) {
		let relativePath;
		try {
			relativePath = normalizeRelativePath(rawPath);
		} catch {
			return { records: null, corrupt: true };
		}
		if (
			relativePath !== rawPath ||
			!isObject(record) ||
			typeof record.digest !== 'string' ||
			!DIGEST_PATTERN.test(record.digest) ||
			!isValidFileIndex(record.index, relativePath)
		) {
			return { records: null, corrupt: true };
		}
		records.set(relativePath, record);
	}
	return { records, corrupt: false };
}

function contentDigest(content) {
	return crypto.createHash('sha256')
		.update(Buffer.isBuffer(content) ? content : Buffer.from(content))
		.digest('hex');
}

class RepositoryMapCache {
	constructor({
		storageDirectory,
		workspaceIdentity,
		parserFingerprint = DEFAULT_PARSER_FINGERPRINT,
		fileSystem = fsPromises,
		cacheFilePath,
	}) {
		this.storageDirectory = storageDirectory;
		this.workspaceIdentity = workspaceIdentity;
		this.parserFingerprint = parserFingerprint;
		this.fileSystem = fileSystem;
		this.cacheFilePath = cacheFilePath ||
			getCacheFilePath(storageDirectory, workspaceIdentity);
		this.records = new Map();
		this.dirty = false;
		this.recoveryReason = null;
	}

	async load() {
		let storageStat;
		try {
			storageStat = await this.fileSystem.lstat(this.storageDirectory);
		} catch (error) {
			if (error.code === 'ENOENT') {
				return this;
			}
			throw error;
		}
		if (storageStat.isSymbolicLink() || !storageStat.isDirectory()) {
			this.recoveryReason = 'invalid-storage-directory';
			return this;
		}

		const cacheDirectory = path.dirname(this.cacheFilePath);
		let directoryStat;
		try {
			directoryStat = await this.fileSystem.lstat(cacheDirectory);
		} catch (error) {
			if (error.code === 'ENOENT') {
				return this;
			}
			throw error;
		}
		if (directoryStat.isSymbolicLink() || !directoryStat.isDirectory()) {
			this.recoveryReason = 'invalid-cache-directory';
			return this;
		}

		let stat;
		try {
			stat = await this.fileSystem.lstat(this.cacheFilePath);
		} catch (error) {
			if (error.code === 'ENOENT') {
				return this;
			}
			throw error;
		}

		if (!stat.isFile() || stat.isSymbolicLink()) {
			this.dirty = true;
			this.recoveryReason = 'invalid-cache-file';
			return this;
		}

		try {
			const contents = await this.fileSystem.readFile(this.cacheFilePath, 'utf8');
			const parsed = parseCache(
				JSON.parse(contents),
				this.workspaceIdentity,
				this.parserFingerprint,
			);
			if (!parsed.records) {
				this.dirty = true;
				if (parsed.corrupt) {
					this.recoveryReason = 'invalid-cache-data';
				}
				return this;
			}
			this.records = parsed.records;
		} catch (error) {
			if (error instanceof SyntaxError) {
				this.dirty = true;
				this.recoveryReason = 'invalid-cache-json';
				return this;
			}
			throw error;
		}
		return this;
	}

	async getOrParse(relativePath, content, parse) {
		const normalizedPath = normalizeRelativePath(relativePath);
		const digest = contentDigest(content);
		const existing = this.records.get(normalizedPath);
		if (existing && existing.digest === digest) {
			return cloneIndex(existing.index);
		}

		const index = await parse();
		if (!isValidFileIndex(index, normalizedPath)) {
			throw new TypeError('The parser returned an invalid file index.');
		}
		this.records.set(normalizedPath, { digest, index: cloneIndex(index) });
		this.dirty = true;
		return cloneIndex(index);
	}

	retain(relativePaths) {
		const currentPaths = new Set([...relativePaths].map(normalizeRelativePath));
		for (const relativePath of this.records.keys()) {
			if (!currentPaths.has(relativePath)) {
				this.records.delete(relativePath);
				this.dirty = true;
			}
		}
	}

	async save() {
		if (!this.dirty) {
			return;
		}
		const directory = path.dirname(this.cacheFilePath);
		await this.fileSystem.mkdir(this.storageDirectory, { recursive: true });
		const storageStat = await this.fileSystem.lstat(this.storageDirectory);
		if (storageStat.isSymbolicLink() || !storageStat.isDirectory()) {
			throw new Error('Refusing to write repository-map cache through an unsafe storage path.');
		}
		await this.fileSystem.mkdir(directory, { recursive: true });
		const directoryStat = await this.fileSystem.lstat(directory);
		if (directoryStat.isSymbolicLink() || !directoryStat.isDirectory()) {
			throw new Error('Refusing to write repository-map cache through a non-directory path.');
		}

		const temporaryPath = `${this.cacheFilePath}.${process.pid}.${crypto.randomUUID()}.tmp`;
		const serialized = `${JSON.stringify({
			version: REPOSITORY_MAP_CACHE_VERSION,
			workspaceIdentity: this.workspaceIdentity,
			parserFingerprint: this.parserFingerprint,
			records: Object.fromEntries(this.records),
		})}\n`;
		try {
			const handle = await this.fileSystem.open(temporaryPath, 'wx', 0o600);
			try {
				await handle.writeFile(serialized, 'utf8');
				await handle.sync();
			} finally {
				await handle.close();
			}
			await this.fileSystem.rename(temporaryPath, this.cacheFilePath);
			this.dirty = false;
		} catch (error) {
			await this.fileSystem.rm(temporaryPath, { force: true });
			throw error;
		}
	}
}

async function openRepositoryMapCache({
	storageDirectory,
	workspaceRoot,
	parserFingerprint = DEFAULT_PARSER_FINGERPRINT,
	fileSystem = fsPromises,
}) {
	if (typeof storageDirectory !== 'string' || !storageDirectory) {
		throw new TypeError('An extension storage directory is required.');
	}
	if (typeof parserFingerprint !== 'string' || !parserFingerprint) {
		throw new TypeError('A parser fingerprint is required.');
	}
	const workspaceIdentity = await resolveWorkspaceIdentity(workspaceRoot);
	return new RepositoryMapCache({
		storageDirectory,
		workspaceIdentity,
		parserFingerprint,
		fileSystem,
	}).load();
}

async function removeWorkspaceRepositoryMapCache({
	storageDirectory,
	workspaceRoot,
	fileSystem = fsPromises,
}) {
	if (typeof storageDirectory !== 'string' || !storageDirectory) {
		throw new TypeError('An extension storage directory is required.');
	}
	const workspaceIdentity = await resolveWorkspaceIdentity(workspaceRoot);
	const cacheFilePath = getCacheFilePath(storageDirectory, workspaceIdentity);
	const cacheDirectory = path.dirname(cacheFilePath);
	try {
		const storageStat = await fileSystem.lstat(storageDirectory);
		if (storageStat.isSymbolicLink() || !storageStat.isDirectory()) {
			return false;
		}
		const directoryStat = await fileSystem.lstat(cacheDirectory);
		if (directoryStat.isSymbolicLink() || !directoryStat.isDirectory()) {
			return false;
		}
		await fileSystem.rm(cacheFilePath, { force: true });
		return true;
	} catch (error) {
		if (error.code === 'ENOENT') {
			return true;
		}
		throw error;
	}
}

module.exports = {
	REPOSITORY_MAP_CACHE_VERSION,
	RepositoryMapCache,
	getCacheFilePath,
	openRepositoryMapCache,
	removeWorkspaceRepositoryMapCache,
};
