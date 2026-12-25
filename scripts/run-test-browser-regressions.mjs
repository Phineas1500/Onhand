// The shared test-browser helper leaves no process and no profile folder
// behind, whichever way a suite ends. Uses stand-ins for the browser, so it
// needs none installed and opens no window.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

if (process.platform === "win32") {
	console.log("Test browser clean-up: SKIP (needs ps and pgrep)");
	process.exit(0);
}

const HELPER = new URL("./lib/test-browser.mjs", import.meta.url).href;
const work = await mkdtemp(join(tmpdir(), "onhand-test-browser-check-"));
const profiles = join(work, "profiles");
await mkdir(profiles);

// A browser that closes when asked, one that has to be stopped, and a wrapper
// that hands the browser to somebody else and goes, as `open -g` does.
const asked = join(work, "asked-to-close");
const browser = join(work, "browser.mjs");
await writeFile(browser, `import { writeFileSync } from "node:fs";
const profile = process.argv.find((arg) => arg.startsWith("--user-data-dir=")).split("=")[1];
process.on("SIGTERM", () => {
	if (process.argv.includes("--stubborn")) return;
	writeFileSync(${JSON.stringify(asked)}, "");
	process.exit(0);
});
writeFileSync(profile + "/started", String(process.pid));
setInterval(() => {}, 1000);
`);
const wrapper = join(work, "wrapper.sh");
await writeFile(wrapper, `#!/bin/sh\n"${process.execPath}" "${browser}" "$@" >/dev/null 2>&1 &\nsleep 60\n`);
await chmod(wrapper, 0o755);

const suite = join(work, "suite.mjs");
await writeFile(suite, `import { existsSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { removeTestProfile, startTestBrowser, stopTestBrowser } from ${JSON.stringify(HELPER)};
const [ending, kind] = process.argv.slice(2);
const profile = await mkdtemp(${JSON.stringify(join(profiles, "p-"))});
const extra = kind === "stubborn" ? ["--stubborn"] : [];
const child = kind === "wrapper"
	? startTestBrowser(${JSON.stringify(wrapper)}, profile, extra)
	: startTestBrowser(process.execPath, profile, extra);
while (!existsSync(profile + "/started")) await new Promise((resolve) => setTimeout(resolve, 20));
if (ending === "finish") { await stopTestBrowser(child); await removeTestProfile(profile); }
if (ending === "throw") throw new Error("expected by the check");
if (ending === "exit") process.exit(1);
console.log("ready");
if (ending === "signal") setInterval(() => {}, 1000);
`);

const left = () => String(spawnSync("pgrep", ["-f", "--", `--user-data-dir=${profiles}/`], { encoding: "utf8" }).stdout).trim();

async function runSuite(ending, kind, signal) {
	const args = [suite, ending, kind];
	const child = spawn(process.execPath, args, { stdio: ["ignore", "pipe", "ignore"] });
	if (signal) child.stdout.once("data", () => child.kill(signal));
	const code = await new Promise((resolve) => child.once("exit", (exitCode, by) => resolve(exitCode ?? by)));
	const name = `${kind} browser, ${signal || ending}`;
	assert.equal(left(), "", `${name}: no browser may be left running`);
	assert.deepEqual(await readdir(profiles), [], `${name}: no profile folder may be left`);
	return code;
}

try {
	// node treats an unknown leading option as its own, so the plain browser is
	// started through a small executable.
	const direct = join(work, "direct.sh");
	await writeFile(direct, `#!/bin/sh\nexec "${process.execPath}" "${browser}" "$@"\n`);
	await chmod(direct, 0o755);
	const source = await (await import("node:fs/promises")).readFile(suite, "utf8");
	await writeFile(suite, source.replace("startTestBrowser(process.execPath,", `startTestBrowser(${JSON.stringify(direct)},`));

	for (const kind of ["plain", "wrapper"]) {
		await rm(asked, { force: true });
		assert.equal(await runSuite("finish", kind), 0);
		assert.ok(existsSync(asked), `${kind} browser: the browser itself is asked to close, so it can finish writing its profile`);
		assert.equal(await runSuite("throw", kind), 1);
		assert.equal(await runSuite("exit", kind), 1);
		assert.equal(await runSuite("signal", kind, "SIGINT"), 130);
		assert.equal(await runSuite("signal", kind, "SIGTERM"), 143);
	}
	assert.equal(await runSuite("exit", "stubborn"), 1);
	assert.equal(await runSuite("finish", "stubborn"), 0);
	console.log("Test browser clean-up: PASS (finish, failure, exit, Ctrl-C and TERM; plain, wrapped and stubborn browsers)");
} finally {
	for (const pid of left().split("\n").filter(Boolean)) process.kill(Number(pid), "SIGKILL");
	await rm(work, { recursive: true, force: true });
}
