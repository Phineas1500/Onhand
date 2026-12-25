// Runs test suites side by side and keeps each one's whole output.
//
//   npm test                         every suite that needs no browser
//   npm test -- sidebar connector    the suites whose name contains one of these
//   npm test -- --browser zoom       browser suites, which only run when asked for
//   npm test -- --list               names, without running anything
//
// The offline suites spend most of their time waiting on timers, so three at
// once take little more than the longest of them. Three is the limit for the
// whole machine, not for one run: agents in several worktrees often test at the
// same moment, and past a point the suites only make each other miss timeouts.
// Browser suites take turns, one on the machine at a time.
//
// The output of each suite is in tmp/test-logs/<suite>.log, so reading more of
// it never needs a second run.
import { spawn } from "node:child_process";
import { createWriteStream } from "node:fs";
import { mkdir, readFile } from "node:fs/promises";
import { createServer } from "node:net";
import { fileURLToPath } from "node:url";
import packageJson from "../package.json" with { type: "json" };

// Longest first: the run ends when the last one does.
const OFFLINE = [
	"test:browser-runtime-regressions", "test:page-toolkit-regressions", "test:sidebar-regressions", "test:free-tier-worker-runtime",
	"website:verify-analytics", "test:free-tier-worker-regressions", "test:connector-accounts", "test:live-voice-regressions",
	"test:connector", "test:pdf-viewer-review", "smoke:browser-runtime --ports --json", "test:connector-relay", "test:free-tier-ops-report", "test:weekly-digest",
	"test:usage-dashboard", "test:agent-runtime-modules", "test:agent-trajectory-eval", "test:routing-probe", "test:raindrop-pilot",
	"test:preflight", "website:check-markdown", "website:check-fonts", "website:check-seo", "website:check-tools",
];
const BROWSER = ["test:real-pdf-zoom", "test:real-browser-anchoring", "test:real-runtime-review", "test:real-sidebar-workflows", "test:pdf-highlight-alignment"];
// The others run without a window unless ONHAND_TEST_BROWSER_FLAGS says otherwise:
// a window takes the screen, and one that is covered stops drawing and fails.
const NEEDS_WINDOW = "test:real-sidebar-workflows";

// A place is a port on this machine that one process can listen on at a time.
// The system frees it when that process ends, however it ends, so a killed run
// never leaves a place taken the way a lock file would.
const PLACES = [29417, 29418, 29419];
const BROWSER_PLACE = [29420];
const FAILED_TAIL_LINES = 40;
const root = fileURLToPath(new URL("..", import.meta.url));
const logs = new URL("../tmp/test-logs/", import.meta.url);

function hold(port) {
	return new Promise((resolve, reject) => {
		const server = createServer();
		server.once("error", (error) => (error.code === "EADDRINUSE" ? resolve(null) : reject(error)));
		server.listen({ port, host: "127.0.0.1", exclusive: true }, () => resolve(() => new Promise((done) => server.close(done))));
	});
}

async function takePlace(ports, name) {
	for (let waited = 0; ; waited += 1) {
		for (const port of ports) {
			const release = await hold(port);
			if (release) return release;
		}
		if (waited === 80) console.log(`   …   ${name} is waiting for its turn on this machine`);
		await new Promise((resolve) => setTimeout(resolve, 250));
	}
}

// One suite of a run waits at a time, so they start in the order of the lists.
let queue = Promise.resolve();
function takeTurn(name) {
	const turn = queue.then(async () => {
		const releases = BROWSER.includes(name) ? [await takePlace(BROWSER_PLACE, name)] : [];
		releases.unshift(await takePlace(PLACES, name));
		return releases;
	});
	queue = turn.catch(() => {});
	return turn;
}

const seconds = (since) => `${((performance.now() - since) / 1000).toFixed(1)} s`;

// The suites read the built extension, so it is built once, before any of them.
async function build() {
	const child = spawn("npm", ["run", "--silent", "build:extension"], { cwd: root, stdio: ["ignore", "pipe", "pipe"] });
	running.add(child);
	let output = "";
	for (const stream of [child.stdout, child.stderr]) stream.setEncoding("utf8").on("data", (text) => { output += text; });
	const code = await new Promise((resolve) => child.once("close", resolve));
	running.delete(child);
	if (code === 0) return;
	console.error(`${output.trimEnd()}\n\nThe extension did not build, so no suite was run.`);
	process.exit(1);
}

async function runSuite(suite) {
	const [name, ...options] = suite.split(" ");
	const releases = await takeTurn(name);
	const started = performance.now();
	const file = new URL(`${name.replace(/:/g, "-")}.log`, logs);
	const log = createWriteStream(file);
	// Every one of these scripts is `node <file> [options]`. Started without npm,
	// stopping the run stops the suite itself.
	const env = BROWSER.includes(name) && name !== NEEDS_WINDOW ? { ONHAND_TEST_BROWSER_FLAGS: "--headless=new --use-mock-keychain", ...process.env } : process.env;
	const child = spawn(process.execPath, [...packageJson.scripts[name].split(" ").slice(1), ...options], { cwd: root, env, stdio: ["ignore", "pipe", "pipe"] });
	running.add(child);
	child.stdout.pipe(log, { end: false });
	child.stderr.pipe(log, { end: false });
	const failed = await new Promise((resolve) => {
		child.once("error", (error) => resolve(error.message));
		child.once("close", (code, signal) => resolve(code === 0 ? "" : signal ? `stopped by ${signal}` : `exit ${code}`));
	});
	running.delete(child);
	await new Promise((resolve) => log.end(resolve));
	for (const release of releases) await release();
	console.log(`${failed ? "FAILED" : "passed"}  ${name}  ${seconds(started)}${failed ? `  (${failed})` : ""}`);
	return { name, failed, file: fileURLToPath(file) };
}

const args = process.argv.slice(2);
const unknown = args.filter((arg) => arg.startsWith("-") && !["--browser", "--list"].includes(arg));
const wanted = args.filter((arg) => !arg.startsWith("-"));
const known = args.includes("--browser") ? BROWSER : OFFLINE;
const unmatched = wanted.filter((word) => !known.some((name) => name.includes(word)));
if (unknown.length || unmatched.length) {
	console.error(`No such ${unknown.length ? "option" : "suite"}: ${[...unknown, ...unmatched].join(", ")}. See --list, or --browser --list.`);
	process.exit(2);
}
const suites = known.filter((name) => !wanted.length || wanted.some((word) => name.includes(word)));
if (args.includes("--list")) {
	console.log(suites.join("\n"));
	process.exit(0);
}

const running = new Set();
for (const [signal, code] of [["SIGINT", 130], ["SIGTERM", 143], ["SIGHUP", 129]]) {
	process.once(signal, () => {
		for (const child of running) child.kill("SIGTERM");
		process.exit(code);
	});
}

await mkdir(logs, { recursive: true });
const started = performance.now();
await build();
const results = await Promise.all(suites.map(runSuite));
const failures = results.filter((result) => result.failed);
for (const { name, failed, file } of failures) {
	const lines = (await readFile(file, "utf8")).trimEnd().split("\n");
	console.log(`\n--- ${name} (${failed}), last ${Math.min(lines.length, FAILED_TAIL_LINES)} of ${lines.length} lines of ${file}\n${lines.slice(-FAILED_TAIL_LINES).join("\n")}`);
}
console.log(`\n${results.length - failures.length} of ${results.length} suites passed in ${seconds(started)}. Full output: tmp/test-logs/`);
process.exitCode = failures.length ? 1 : 0;
