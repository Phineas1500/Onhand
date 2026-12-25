import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// The test clock (skip-idle-time.mjs) must not change what a check means:
// timers keep their order and their distance, a limit does not run out on work
// that is still under way, and nothing that was cancelled fires. The same
// checks hold in real time (ONHAND_TEST_REAL_TIME=1).
export async function runSkipIdleTimeRegressions() {
	const order = [];
	const startedAt = Date.now();
	const repeat = setInterval(() => order.push("every 40"), 40);
	const cancelled = setTimeout(() => order.push("cancelled"), 50);
	setTimeout(() => { order.push("after 45"); clearTimeout(cancelled); }, 45);
	await Promise.all([wait(100).then(() => order.push("after 100")), wait(20).then(() => order.push("after 20"))]);
	clearInterval(repeat);
	assert.deepEqual(order, ["after 20", "every 40", "after 45", "every 40", "after 100"], "timers fire in the order they are due");
	const tookMs = Date.now() - startedAt;
	assert.ok(tookMs >= 99 && tookMs < 1000, `Date.now() moves by the wait (${tookMs} ms for 100)`);

	// However long the code runs, both clocks tell the same time, so what one
	// of them limits cannot end before what the other one waits for.
	const [dateBefore, performanceBefore, runsUntil] = [Date.now(), performance.now(), process.hrtime.bigint() + 60_000_000n];
	while (process.hrtime.bigint() < runsUntil);
	const apartMs = Math.abs((performance.now() - performanceBefore) - (Date.now() - dateBefore));
	assert.ok(apartMs <= 2, `Date.now() and performance.now() stay together (${apartMs} ms apart)`);

	// Reading a file is work: a limit far longer than the read never ends first.
	for (let round = 0; round < 20; round += 1) {
		const first = await Promise.race([readFile(new URL(import.meta.url)).then(() => "read"), wait(5000).then(() => "limit")]);
		assert.equal(first, "read", "a time limit does not run out while a file is being read");
	}
	const digested = await Promise.race([crypto.subtle.digest("SHA-256", new Uint8Array(1 << 22)).then(() => "digest"), wait(5000).then(() => "limit")]);
	assert.equal(digested, "digest", "nor while a digest is being worked out");
	const packed = new Response(new Blob([randomBytes(1 << 22)]).stream().pipeThrough(new CompressionStream("gzip")).pipeThrough(new DecompressionStream("gzip"))).arrayBuffer();
	assert.equal(await Promise.race([packed.then((bytes) => bytes.byteLength), wait(5000).then(() => "limit")]), 1 << 22, "nor while a body is being packed or unpacked");

	await assert.rejects(
		new Promise((_, reject) => { const signal = AbortSignal.timeout(30); signal.addEventListener("abort", () => reject(signal.reason)); setTimeout(() => {}, 60); }),
		{ name: "TimeoutError" },
		"AbortSignal.timeout ends with the same clock",
	);
	console.log("Test clock: timers in order, and no limit that runs out on open work passed");
}
