const assert = require('assert');
const {
	resolveRtkAsset,
	sha256,
	safeFileName,
	downloadUrl,
	PINNED_ARCHIVE_SHA256,
} = require('../src/tools/rtk/runtime');
const packageJson = require('../package.json');

suite('Extension Test Suite', () => {
	test('Brevity setup and skill commands are available', () => {
		const commands = packageJson.contributes.commands.map((command) => command.command);
		assert.ok(commands.includes('brevity.activate'));
		assert.ok(commands.includes('brevity.installPersonalSkill'));
		assert.ok(commands.includes('brevity.useWorkspaceSkill'));
		assert.ok(commands.includes('brevity.disableSkill'));
		assert.ok(!commands.includes('brevity.installPersonalHook'));
		assert.ok(!commands.includes('brevity.useWorkspaceHooks'));
		assert.ok(!commands.includes('brevity.disableHooks'));
	});

	test('RTK assets map supported platforms', () => {
		assert.strictEqual(resolveRtkAsset('linux', 'x64').asset, 'rtk-oss-x86_64-unknown-linux-musl.tar.gz');
		assert.strictEqual(resolveRtkAsset('linux', 'arm64').asset, 'rtk-oss-aarch64-unknown-linux-musl.tar.gz');
		assert.strictEqual(resolveRtkAsset('darwin', 'arm64').asset, 'rtk-oss-aarch64-apple-darwin.tar.gz');
		assert.strictEqual(resolveRtkAsset('win32', 'x64').asset, 'rtk-oss-x86_64-pc-windows-msvc.zip');
		assert.strictEqual(resolveRtkAsset('freebsd', 'x64'), null);
	});

	test('RTK archive hashes are calculated consistently', () => {
		assert.strictEqual(sha256(Buffer.from('rtk')), '3dc0deea30053c57bcbb7c1ff189b8cd5668eea42faf9b1aff650d1a4a7eb0de');
	});

	test('RTK archive names reject unsafe paths', () => {
		assert.throws(() => safeFileName('../rtk'), /Unsafe archive entry/);
		assert.throws(() => safeFileName('/tmp/rtk'), /Unsafe archive entry/);
		assert.strictEqual(safeFileName('./rtk'), 'rtk');
	});

	test('RTK downloads require HTTPS and use immutable release hashes', async () => {
		await assert.rejects(() => downloadUrl('http://example.com/rtk'), /HTTPS/);
		assert.strictEqual(
			PINNED_ARCHIVE_SHA256['rtk-oss-x86_64-unknown-linux-musl.tar.gz'],
			'5dc4110f886e9b47e9380d3028d75ec266666bc70747f5aaf78572d8d2a48d71',
		);
	});
});
