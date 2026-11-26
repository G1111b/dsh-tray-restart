/**
 * Host half of dsh-tray-restart.
 *
 * DeepSeek Harness draws its tray icon from the Electron main process, and the
 * tray menu template lives inside the shipped `app.asar` (lib/main.js,
 * DesktopTray#relabel). A Cordis plugin runs in the Host child process, which is
 * a plain Node process with no access to Electron's Tray/Menu API, so the menu
 * cannot be extended at runtime. Instead this plugin keeps an equal-length,
 * byte-range patch of that one menu template applied: the patched template adds
 * a `重启` entry that runs `app.relaunch()` + the normal quit path.
 *
 * The patch is applied by a real (non-Electron) Node process because Electron's
 * fs layer refuses to open `app.asar` itself as a file. Applying it is idempotent
 * and does nothing once the menu already carries the entry, which makes the
 * plugin self-healing: a DSH upgrade replaces app.asar, and the next Host start
 * puts the menu item back.
 */
import { spawnSync } from 'node:child_process';
import { readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const name = 'tray-restart';

const here = dirname(fileURLToPath(import.meta.url));
const scriptPath = join(here, 'scripts', 'tray-restart-patch.cjs');
const backupDir = join(here, 'backup');

function isFile(candidate) {
	try {
		return statSync(candidate).isFile();
	} catch {
		return false;
	}
}

/** Locate a standalone Node binary: Electron's bundled fs cannot open app.asar itself. */
function findPlainNode() {
	const candidates = [];
	if (process.env.DSH_PLAIN_NODE) candidates.push(process.env.DSH_PLAIN_NODE);
	const runtimes = join(homedir(), '.dsh', 'dsh-runtimes');
	try {
		for (const id of readdirSync(runtimes)) {
			candidates.push(join(runtimes, id, 'dependencies', 'node', 'bin', 'node.exe'));
			candidates.push(join(runtimes, id, 'dependencies', 'node', 'bin', 'node'));
		}
	} catch {
		// No managed runtimes; fall through to PATH.
	}
	for (const candidate of candidates) {
		if (isFile(candidate)) return candidate;
	}
	return 'node';
}

/** Resolve the app.asar that belongs to the running desktop app. */
function resolveAsar() {
	if (process.env.DSH_ASAR_PATH) return process.env.DSH_ASAR_PATH;
	const installDir = process.env.DSH_INSTALL_DIR;
	if (installDir && installDir.includes('app.asar')) {
		return installDir.slice(0, installDir.indexOf('app.asar')) + 'app.asar';
	}
	const exeDir = process.execPath ? dirname(process.execPath) : '';
	const sibling = exeDir ? join(exeDir, 'resources', 'app.asar') : '';
	return sibling && isFile(sibling) ? sibling : null;
}

function runPatch(mode) {
	const node = findPlainNode();
	const asarPath = resolveAsar();
	const args = [scriptPath, mode];
	if (asarPath) args.push('--asar', asarPath);
	args.push('--backup', backupDir);

	// A plain Node must not inherit ELECTRON_RUN_AS_NODE semantics from the Host.
	const env = { ...process.env };
	delete env.ELECTRON_RUN_AS_NODE;

	const result = spawnSync(node, args, {
		encoding: 'utf8',
		windowsHide: true,
		timeout: 60_000,
		env,
	});
	if (result.error) return { ok: false, message: `无法启动补丁进程: ${result.error.message}` };
	const stdout = (result.stdout ?? '').trim();
	const stderr = (result.stderr ?? '').trim();
	let parsed = null;
	try {
		parsed = JSON.parse(stdout.split('\n').slice(0, 1).join('\n') || stdout);
	} catch {
		try {
			parsed = JSON.parse(stdout);
		} catch {
			parsed = null;
		}
	}
	const ok = result.status === 0 && parsed !== null && parsed.ok !== false;
	return {
		ok,
		message: parsed?.message ?? (ok ? 'ok' : stderr || stdout || `退出码 ${result.status}`),
		changed: parsed?.changed === true,
	};
}

export function apply(ctx) {
	const logger = (() => {
		try {
			return ctx?.logger?.('tray-restart') ?? null;
		} catch {
			return null;
		}
	})();
	const info = (message) => (logger?.info ? logger.info(message) : console.log(`[tray-restart] ${message}`));
	const warn = (message) => (logger?.warn ? logger.warn(message) : console.warn(`[tray-restart] ${message}`));

	if (process.platform !== 'win32') {
		info('非 Windows 平台，跳过托盘补丁');
		return;
	}

	let result;
	try {
		result = runPatch('apply');
	} catch (error) {
		warn(`托盘补丁异常: ${error instanceof Error ? error.message : String(error)}`);
		return;
	}

	if (!result.ok) {
		warn(`托盘补丁未生效: ${result.message}（托盘右键暂无重启项，可在 Plugins 里重试或手动运行 scripts/tray-restart-patch.cjs apply）`);
		return;
	}
	if (result.changed) {
		info('已写入托盘“重启 DeepSeek Harness”菜单，下次启动后可见');
	} else {
		info('托盘菜单已就绪：打开应用 / 重启 DeepSeek Harness / 退出应用');
	}
}

/** Exposed for the Plugin Manager detail page and troubleshooting. */
export function status() {
	return runPatch('check');
}
