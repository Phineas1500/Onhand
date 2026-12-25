// A test browser never outlives the suite that started it, and its profile
// folder goes with it. Suites used to stop their own browser in a `finally`,
// which a timeout's process.exit(), Ctrl-C and a killed run all skip. The
// leftovers then held memory until somebody noticed them.
//
// Two things make this hold:
// - The clean-up hangs on the process's exit, so every way out goes through it.
// - The browser is found by its profile folder as well as by its process id.
//   ONHAND_TEST_BROWSER may be a wrapper that hands the browser to the system
//   (`open -g` on macOS), and then the process we started is not the browser.
import { spawn, spawnSync } from "node:child_process";
import { rmSync } from "node:fs";
import { rm } from "node:fs/promises";

const STOP_WAIT_MS = 5000;
const REMOVE = { recursive: true, force: true, maxRetries: 5, retryDelay: 200 };
const running = new Map();
const profiles = new Set();
let watching = false;

// Every process of the browser on this profile. The browser itself is the one
// without a --type; its helpers name the profile too.
function browserProcesses(profile) {
	const listed = spawnSync("ps", ["-Awwo", "pid=,args="], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
	return String(listed.stdout || "").split("\n")
		.filter((line) => `${line} `.includes(` --user-data-dir=${profile} `))
		.map((line) => ({ pid: Number.parseInt(line, 10), helper: line.includes(" --type=") }))
		.filter(({ pid }) => pid > 1 && pid !== process.pid);
}

function signal(pid, name) {
	try {
		process.kill(pid, name);
	} catch {}
}

function killNow(child, profile) {
	try {
		if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
	} catch {}
	for (const { pid } of browserProcesses(profile)) signal(pid, "SIGKILL");
}

function watchForExit() {
	if (watching) return;
	watching = true;
	process.on("exit", () => {
		for (const [child, profile] of running) killNow(child, profile);
		for (const profile of profiles) {
			try {
				rmSync(profile, REMOVE);
			} catch (error) {
				console.error(`Could not remove the test profile ${profile}: ${error.message}`);
			}
		}
	});
	for (const [signal, code] of [["SIGINT", 130], ["SIGTERM", 143], ["SIGHUP", 129]]) process.once(signal, () => process.exit(code));
}

// Starts a browser on a profile folder that belongs to this run. Pass
// `keepProfile` when the folder is not this run's to delete. Every suite takes
// more flags from ONHAND_TEST_BROWSER_FLAGS, such as --headless=new, which
// keeps the browser off the screen and out of the way of other work.
export function startTestBrowser(binary, profile, args, { env = process.env, keepProfile = false } = {}) {
	watchForExit();
	if (!keepProfile) profiles.add(profile);
	const extraFlags = String(env.ONHAND_TEST_BROWSER_FLAGS || "").split(/\s+/).filter(Boolean);
	const child = spawn(binary, [`--user-data-dir=${profile}`, ...extraFlags, ...args], { stdio: "ignore", detached: false, env });
	running.set(child, profile);
	return child;
}

// Asks the browser to close, so it can finish writing its profile, and stops
// it when it does not. Resolves once nothing is using the profile.
export async function stopTestBrowser(child) {
	const profile = running.get(child);
	if (!profile) return;
	const expires = Date.now() + STOP_WAIT_MS;
	// Behind a wrapper, the process we started is not the one to ask.
	const asked = new Set(browserProcesses(profile).filter(({ helper }) => !helper).map(({ pid }) => pid));
	if (child.exitCode === null && child.signalCode === null) asked.add(child.pid);
	for (const pid of asked) signal(pid, "SIGTERM");
	while (Date.now() < expires) {
		if ((child.exitCode !== null || child.signalCode !== null) && !browserProcesses(profile).length) break;
		await new Promise((resolve) => setTimeout(resolve, 50));
	}
	killNow(child, profile);
	running.delete(child);
}

export async function removeTestProfile(profile) {
	await rm(profile, REMOVE);
	profiles.delete(profile);
}

// For `--keep-browser`: the browser and its profile are the caller's from here.
export function keepTestBrowser(child) {
	profiles.delete(running.get(child));
	running.delete(child);
	child.unref();
}
