const fs = require('node:fs');
const yauzl = require('yauzl');
const path = require('path');
const packageJson = require('../package.json');

const defaultArchive = fs.existsSync(path.resolve('brevity.vsix'))
	? 'brevity.vsix'
	: `brevity-${packageJson.version}.vsix`;
const archivePath = path.resolve(process.argv[2] || defaultArchive);
const REQUIRED_PARSER_FILES = new Set([
	'extension/node_modules/@vscode/tree-sitter-wasm/LICENSE',
	'extension/node_modules/@vscode/tree-sitter-wasm/package.json',
	'extension/node_modules/@vscode/tree-sitter-wasm/wasm/tree-sitter.js',
	'extension/node_modules/@vscode/tree-sitter-wasm/wasm/tree-sitter.wasm',
	'extension/node_modules/@vscode/tree-sitter-wasm/wasm/tree-sitter-javascript.wasm',
	'extension/node_modules/@vscode/tree-sitter-wasm/wasm/tree-sitter-typescript.wasm',
	'extension/node_modules/@vscode/tree-sitter-wasm/wasm/tree-sitter-tsx.wasm',
	'extension/node_modules/@vscode/tree-sitter-wasm/wasm/tree-sitter-python.wasm',
]);
const REQUIRED_REPOSITORY_MAP_FILES = new Set([
	'extension/src/core/repoMap/cache.js',
	'extension/src/core/repoMap/fileDiscovery.js',
	'extension/src/core/repoMap/hookManager.js',
	'extension/src/core/repoMap/parser.js',
	'extension/src/core/repoMap/promptHook.js',
	'extension/src/core/repoMap/ranking.js',
	'extension/src/core/repoMap/rendering.js',
]);

function isForbidden(entryName) {
	const name = entryName.replace(/\\/g, '/');
	const base = name.split('/').pop();
	return (
		(name.includes('/node_modules/') && !REQUIRED_PARSER_FILES.has(name)) ||
		name.includes('/.vscode-test/') ||
		name.includes('/test/') ||
		name.includes('/scripts/') ||
		name.includes('/docs/') ||
		name.includes('/.github/') ||
		name.endsWith('/.env') ||
		name.endsWith('/.env.local') ||
		name.endsWith('/.gitignore') ||
		base === 'rtk' ||
		base === 'rtk.exe'
	);
}

yauzl.open(archivePath, { lazyEntries: true }, (openError, zipFile) => {
	if (openError) {
		console.error(openError.message);
		process.exit(1);
	}

	const forbidden = [];
	let hasPackageJson = false;
	let hasExtensionEntry = false;
	let hasCommandSkill = false;
	const missingParserFiles = new Set(REQUIRED_PARSER_FILES);
	const missingRepositoryMapFiles = new Set(REQUIRED_REPOSITORY_MAP_FILES);

	zipFile.readEntry();
	zipFile.on('entry', (entry) => {
		if (entry.fileName === 'extension/package.json') {
			hasPackageJson = true;
		}
		if (entry.fileName === 'extension/extension.js') {
			hasExtensionEntry = true;
		}
		if (entry.fileName === 'extension/skills/brevity-command-routing/SKILL.md') {
			hasCommandSkill = true;
		}
		missingParserFiles.delete(entry.fileName);
		missingRepositoryMapFiles.delete(entry.fileName);
		if (isForbidden(entry.fileName)) {
			forbidden.push(entry.fileName);
		}
		zipFile.readEntry();
	});
	zipFile.on('end', () => {
		if (!hasPackageJson || !hasExtensionEntry || !hasCommandSkill) {
			console.error('VSIX is missing required extension/package.json, extension/extension.js, or the Brevity command skill');
			process.exit(1);
		}
		if (missingParserFiles.size > 0) {
			console.error(`VSIX is missing parser runtime files:\n${[...missingParserFiles].join('\n')}`);
			process.exit(1);
		}
		if (missingRepositoryMapFiles.size > 0) {
			console.error(`VSIX is missing repository-map runtime files:\n${[...missingRepositoryMapFiles].join('\n')}`);
			process.exit(1);
		}
		if (forbidden.length > 0) {
			console.error(`Forbidden VSIX entries:\n${forbidden.join('\n')}`);
			process.exit(1);
		}
		console.log('VSIX contents policy passed');
	});
	zipFile.on('error', (error) => {
		console.error(error.message);
		process.exit(1);
	});
});
