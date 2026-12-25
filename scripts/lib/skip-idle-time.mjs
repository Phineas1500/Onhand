// A clock for the test suites that skips the time a suite spends waiting.
//
// The suites run the extension's real code, so they meet its real delays: a
// retry after 30 s, a scroll watched for 700 ms, a poll every 100 ms. Waiting
// those out took ten times longer than the work between them.
//
// Import this module before anything else. Timers, Date and performance.now()
// then keep a time of their own, which passes only while the process waits.
// When there is nothing left to do but wait, it moves straight to the next
// timer. Every timer still fires, in the same order, and a check such as
// "refused within 500 ms" means what it did before.
//
// While other work is under way (a file being read, a child process, a socket,
// a digest) time passes no faster than it really does, so a limit cannot run
// out early on work that is only slow. Running code takes no time at all, so a
// busy computer cannot fail a check that a quiet one passes. Where how long the
// code runs is the point, wrap that part in `inRealTime`, or measure it with
// process.hrtime.bigint(), which is left alone. A page made by jsdom has a Date
// of its own, which is given the same clock when the page is made.
//
// All three tell the same time on purpose. When performance.now() also counted
// running code, code that watched it gave up before the timers of the test that
// waited for that code, on a computer busy enough.
//
// ONHAND_TEST_REAL_TIME=1 turns it off and runs the suite in real time.
import { performance } from "node:perf_hooks";
import { promisify } from "node:util";
import vm from "node:vm";

const enabled = !process.env.ONHAND_TEST_REAL_TIME && !globalThis.__onhandIdleTimeSkipped;

const realNow = Date.now.bind(Date);
const realPerformanceNow = performance.now.bind(performance);
const realSetTimeout = globalThis.setTimeout;
const realClearTimeout = globalThis.clearTimeout;
const realClearInterval = globalThis.clearInterval;
const realSetImmediate = globalThis.setImmediate;

// Longest single setTimeout; Node treats anything above it as 1 ms.
const MAX_DELAY_MS = 2 ** 31 - 1;
// What a process holds open without having any work to do: its own output, a
// server nobody is talking to, and the clock's own next look.
const RESTING = new Set(["Immediate", "Timeout", "TTYWrap", "PipeWrap", "TCPServerWrap", "PipeServerWrap", "FSEventWrap"]);

let clock = realNow();
const performanceOffset = realPerformanceNow() - clock;
let realSince = null;
let sequence = 0;
let looking = false;
let pause = null;
let restingLooks = 0;
let offThreadWork = 0;
const waiting = new Map();

const time = () => (realSince === null ? clock : clock + realPerformanceNow() - realSince);

class SkippingTimer {
	constructor(callback, delay, args, repeats) {
		const ms = Number(delay);
		this.id = ++sequence;
		this.callback = callback;
		this.args = args;
		this.delay = ms >= 1 && ms <= MAX_DELAY_MS ? Math.trunc(ms) : 1;
		this.repeats = repeats;
		this.held = true;
		this.start();
	}
	start() {
		this.dueAt = time() + this.delay;
		this.order = ++sequence;
		waiting.set(this.id, this);
		look();
	}
	refresh() { if (waiting.has(this.id)) this.start(); return this; }
	ref() { this.held = true; look(); return this; }
	unref() { this.held = false; return this; }
	hasRef() { return this.held; }
	close() { waiting.delete(this.id); return this; }
	[Symbol.toPrimitive]() { return this.id; }
	[Symbol.dispose]() { this.close(); }
}

function nextTimer() {
	let next = null;
	for (const timer of waiting.values()) if (!next || timer.dueAt < next.dueAt || (timer.dueAt === next.dueAt && timer.order < next.order)) next = timer;
	return next;
}

const isResting = () => offThreadWork === 0 && process.getActiveResourcesInfo().every((kind) => RESTING.has(kind));

function endPause() {
	if (!pause) return;
	realClearTimeout(pause.timer);
	if (realSince === null) clock += Math.min(realPerformanceNow() - pause.startedAt, pause.ms);
	pause = null;
}

function look() {
	if (looking) return;
	looking = true;
	endPause();
	realSetImmediate(step);
}

// One timer at a time, each in a turn of its own, as Node runs them: what a
// timer's callback resolves is dealt with before the next timer fires.
function step() {
	looking = false;
	const next = nextTimer();
	if (!next) { restingLooks = 0; return; }
	const wait = next.dueAt - time();
	if (wait <= 0) {
		restingLooks = 0;
		if (next.repeats) next.start();
		else waiting.delete(next.id);
		look();
		next.callback(...next.args);
		return;
	}
	// A timer that was let go with unref() must not keep the process alive.
	const held = [...waiting.values()].some((timer) => timer.held);
	if (held && realSince === null && isResting()) {
		// Looked at twice, so that a callback already queued gets its turn first.
		if (++restingLooks >= 2) { restingLooks = 0; clock += wait; }
		look();
		return;
	}
	restingLooks = 0;
	const ms = Math.min(wait, 2);
	pause = { ms, startedAt: realPerformanceNow(), timer: realSetTimeout(look, ms) };
	if (!held) pause.timer.unref();
}

function clear(timer) {
	if (timer == null) return;
	const id = timer instanceof SkippingTimer ? timer.id : Number(timer);
	if (waiting.delete(id)) return;
	if (typeof timer === "object" && !(timer instanceof SkippingTimer)) { realClearTimeout(timer); realClearInterval(timer); }
}

// The same Date, reading this clock when it is asked for the present.
function skippingDate(Base) {
	const present = () => Math.floor(time());
	Base.now = present;
	return new Proxy(Base, {
		construct: (target, args, newTarget) => Reflect.construct(target, args.length ? args : [present()], newTarget),
		apply: () => new Base(present()).toString(),
	});
}

// Runs a part of a suite in real time: nothing is skipped, and running code
// counts. For a check on work that must be cut short.
export async function inRealTime(run) {
	if (!enabled || realSince !== null) return await run();
	endPause();
	realSince = realPerformanceNow();
	look();
	try {
		return await run();
	} finally {
		clock = time();
		realSince = null;
	}
}

// Moves the clock on by itself, for a check that has to tell apart what happened
// before this moment and after it: running code takes no time on this clock.
export function passTime(ms) {
	if (enabled) { clock += ms; return; }
	for (const until = realNow() + ms; realNow() < until;);
}

if (enabled) {
	globalThis.__onhandIdleTimeSkipped = true;
	const setTimer = (repeats) => (callback, delay, ...args) => {
		if (typeof callback !== "function") throw new TypeError("The callback of a timer must be a function");
		return new SkippingTimer(callback, delay, args, repeats);
	};
	globalThis.setTimeout = setTimer(false);
	globalThis.setInterval = setTimer(true);
	globalThis.setTimeout[promisify.custom] = (delay, value) => new Promise((done) => globalThis.setTimeout(done, delay, value));
	globalThis.clearTimeout = clear;
	globalThis.clearInterval = clear;
	globalThis.Date = skippingDate(Date);
	performance.now = () => time() + performanceOffset;
	const createContext = vm.createContext;
	vm.createContext = (...args) => {
		const context = createContext(...args);
		context.Date = skippingDate(vm.runInContext("Date", context));
		return context;
	};
	AbortSignal.timeout = (delay) => {
		const controller = new AbortController();
		globalThis.setTimeout(() => controller.abort(new DOMException("The operation was aborted due to timeout", "TimeoutError")), delay).unref();
		return controller.signal;
	};
	// Digests and the like run on another thread, which Node does not list as open work.
	const offThread = (result) => {
		if (typeof result?.finally !== "function") return result;
		offThreadWork += 1;
		return result.finally(() => { offThreadWork -= 1; });
	};
	const subtle = globalThis.crypto?.subtle;
	for (const name of subtle ? Object.getOwnPropertyNames(Object.getPrototypeOf(subtle)) : []) {
		if (name === "constructor" || typeof subtle[name] !== "function") continue;
		const run = subtle[name].bind(subtle);
		Object.defineProperty(subtle, name, { configurable: true, writable: true, value: (...args) => offThread(run(...args)) });
	}
	// So does packing and unpacking: each piece written is work until it is taken.
	for (const name of ["CompressionStream", "DecompressionStream"]) {
		const Packer = globalThis[name];
		globalThis[name] = class {
			constructor(format) {
				const packer = new Packer(format);
				const writer = packer.writable.getWriter();
				this.readable = packer.readable;
				this.writable = new WritableStream({
					write: (chunk) => offThread(writer.write(chunk)),
					close: () => offThread(writer.close()),
					abort: (reason) => writer.abort(reason),
				});
			}
		};
	}
}
