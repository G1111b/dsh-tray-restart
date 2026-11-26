#!/usr/bin/env node
/**
 * Equal-length in-place patcher that adds a "重启" (Restart) item to the
 * DeepSeek Harness desktop tray context menu.
 *
 * Why equal length: app.asar stores every entry's offset/size in its JSON header.
 * Rewriting lib/main.js with a different byte count would require rebuilding the
 * whole ~200 MB archive. Replacing the exact same byte range keeps every header
 * offset valid, so the patch is a single guarded write and fully reversible.
 *
 * The patched region is the body of `DesktopTray.prototype.relabel()`.
 *
 * Usage:
 *   node tray-restart-patch.cjs <check|apply|restore> [--asar <path>] [--backup <dir>]
 *
 * Exit code 0 = goal achieved (including "already patched"), 1 = usable error.
 */
const fs = require('fs');
const path = require('path');

const REGION_FILE = 'lib/main.js';
const START_MARK = '\trelabel() {';
const END_MARK = '\t/** Remove the icon;';

function arg(name, fallback) {
	const i = process.argv.indexOf(`--${name}`);
	return i === -1 || i === process.argv.length - 1 ? fallback : process.argv[i + 1];
}

/** Resolve app.asar from an explicit flag, the environment, or the profile layout. */
function resolveAsar(explicit) {
	if (explicit) return explicit;
	if (process.env.DSH_ASAR_PATH) return process.env.DSH_ASAR_PATH;
	const installDir = process.env.DSH_INSTALL_DIR;
	if (installDir) {
		const at = installDir.indexOf('app.asar');
		if (at !== -1) return installDir.slice(0, at) + 'app.asar';
	}
	const exeDir = process.execPath ? path.dirname(process.execPath) : '';
	const sibling = path.join(exeDir, 'resources', 'app.asar');
	if (exeDir && fs.existsSync(sibling)) return sibling;
	throw new Error('无法确定 app.asar 路径，请用 --asar 指定');
}

function readHeader(fd) {
	const head = Buffer.alloc(20);
	fs.readSync(fd, head, 0, 20, 0);
	const headerSize = head.readUInt32LE(4);
	const jsonLen = head.readUInt32LE(12);
	const jsonBuf = Buffer.alloc(jsonLen);
	fs.readSync(fd, jsonBuf, 0, jsonLen, 16);
	return { headerSize, header: JSON.parse(jsonBuf.toString('utf8')) };
}

function entryOf(header, p) {
	let node = header;
	for (const part of p.split('/')) {
		if (!node.files || !node.files[part]) return null;
		node = node.files[part];
	}
	return node;
}

function layout(asarPath) {
	const fd = fs.openSync(asarPath, 'r');
	try {
		const { headerSize, header } = readHeader(fd);
		const entry = entryOf(header, REGION_FILE);
		if (entry === null) throw new Error(`${REGION_FILE} not found inside ${asarPath}`);
		return {
			dataOffset: 8 + headerSize,
			entryFileOffset: 8 + headerSize + Number(entry.offset),
			entrySize: Number(entry.size),
		};
	} finally {
		fs.closeSync(fd);
	}
}

/** The tray template we install; the restart entry is the whole point. */
const MENU_LABEL = '重启 DeepSeek Harness';

function replacement() {
	return [
		'\trelabel() {',
		'\t\tconst { messages } = this.options.locale();',
		'\t\tthis.tray?.setToolTip(messages.aboutProduct);',
		`\t\tthis.tray?.setContextMenu(Menu.buildFromTemplate([{label:messages.openApplication,click:()=>{this.options.open();}},{label:"${MENU_LABEL}",click:()=>{app.relaunch();try{quitWithoutConfirmation()}catch{this.options.quit();};}},{type:"separator"},{label:messages.quitApplication,click:()=>{this.options.quit();}}]));`,
		'\t}',
		'',
	].join('\n');
}

function readMainJs(asarPath, info) {
	const fd = fs.openSync(asarPath, 'r');
	try {
		const buf = Buffer.alloc(info.entrySize);
		fs.readSync(fd, buf, 0, info.entrySize, info.entryFileOffset);
		return buf;
	} finally {
		fs.closeSync(fd);
	}
}

/**
 * Inspect the region without touching the archive.
 * `regionBytes` is measured from the live file so that a DSH update which changes
 * the whitespace or the body length is still handled (we pad to fit).
 */
function state(asarPath) {
	const info = layout(asarPath);
	const buf = readMainJs(asarPath, info);
	const text = buf.toString('utf8');
	const start = text.indexOf(START_MARK);
	if (start === -1) return { patched: false, reason: 'start-mark-not-found', info };
	const end = text.indexOf(END_MARK, start);
	if (end === -1) return { patched: false, reason: 'end-mark-not-found', info };
	const region = text.slice(start, end);
	return {
		patched: region.includes('重启'),
		reason: region.includes('重启') ? 'patched' : 'pristine',
		info,
		start,
		end,
		regionBytes: Buffer.byteLength(region, 'utf8'),
	};
}

function apply(asarPath, backupDir) {
	const info = layout(asarPath);
	const text = readMainJs(asarPath, info).toString('utf8');
	const start = text.indexOf(START_MARK);
	if (start === -1) throw new Error('无法定位托盘菜单代码区域（start-mark-not-found），DSH 可能已升级，请更新定位标记');
	const end = text.indexOf(END_MARK, start);
	if (end === -1) throw new Error('无法定位托盘菜单代码区域（end-mark-not-found），DSH 可能已升级，请更新定位标记');

	const region = text.slice(start, end);
	const regionBytes = Buffer.byteLength(region, 'utf8');
	const needed = Buffer.byteLength(replacement(), 'utf8');
	if (regionBytes < needed) {
		throw new Error(`现有区域只有 ${regionBytes} 字节，放不下 ${needed} 字节的重启菜单，已中止`);
	}

	const next = replacement() + ' '.repeat(regionBytes - needed);
	if (region === next) return { ok: true, changed: false, message: '托盘菜单已是最新，无需重复打补丁' };

	const byteStart = Buffer.byteLength(text.slice(0, start), 'utf8');
	const nextBuf = Buffer.from(next, 'utf8');

	// Keep the pristine bytes exactly once: a later label tweak must not overwrite them.
	fs.mkdirSync(backupDir, { recursive: true });
	const backupPath = path.join(backupDir, 'tray-relabel.orig.bin');
	const metaPath = path.join(backupDir, 'tray-relabel.orig.json');
	if (!fs.existsSync(backupPath) && !region.includes('重启')) {
		const original = Buffer.from(region, 'utf8');
		fs.writeFileSync(backupPath, original);
		fs.writeFileSync(
			metaPath,
			JSON.stringify(
				{
					entryFileOffset: info.entryFileOffset,
					byteStart,
					length: original.length,
					region: original.toString('utf8'),
					createdAt: new Date().toISOString(),
				},
				null,
				2,
			),
		);
	}

	const fd = fs.openSync(asarPath, 'r+');
	try {
		fs.writeSync(fd, nextBuf, 0, nextBuf.length, info.entryFileOffset + byteStart);
	} finally {
		fs.closeSync(fd);
	}

	const after = readMainJs(asarPath, layout(asarPath)).toString('utf8');
	if (!after.includes(MENU_LABEL)) throw new Error('写入后校验失败：未读到新的菜单标签');
	return { ok: true, changed: true, message: `托盘右键菜单已更新为“${MENU_LABEL}”`, backupPath };
}

function restore(asarPath, backupDir) {
	const metaPath = path.join(backupDir, 'tray-relabel.orig.json');
	const backupPath = path.join(backupDir, 'tray-relabel.orig.bin');
	if (!fs.existsSync(metaPath) || !fs.existsSync(backupPath)) {
		throw new Error('没有可用的原始备份（backup/tray-relabel.orig.bin）');
	}
	const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
	const data = fs.readFileSync(backupPath);
	const fd = fs.openSync(asarPath, 'r+');
	try {
		fs.writeSync(fd, data, 0, data.length, meta.entryFileOffset + meta.byteStart);
	} finally {
		fs.closeSync(fd);
	}
	const after = state(asarPath);
	return {
		ok: !after.patched,
		changed: true,
		message: after.patched ? '还原失败，托盘里仍能读到“重启”' : '已还原原始托盘菜单',
	};
}

const mode = process.argv[2] ?? 'check';
const asarPath = resolveAsar(arg('asar', null));
const backupDir = arg('backup', path.resolve(__dirname, '..', 'backup'));

try {
	const out =
		mode === 'check'
			? state(asarPath)
			: mode === 'apply'
				? apply(asarPath, backupDir)
				: mode === 'restore'
					? restore(asarPath, backupDir)
					: (() => {
							throw new Error(`unknown mode: ${mode}`);
						})();
	console.log(JSON.stringify(out, null, 2));
} catch (error) {
	console.error(JSON.stringify({ ok: false, error: error instanceof Error ? error.message : String(error) }));
	process.exitCode = 1;
}
