// Builds evals/fixtures/long-paper.pdf: an invented systems paper, about 20
// pages set as densely as a real one, for the eval cases that ask how a whole
// paper relates to another source (evals/depth/cases.json). The system, the
// traces and every number are made up.
//
// The opening (abstract and introduction, pages 1-2) announces the results
// and fills the 8,000 characters Onhand reads before the model's first step.
// What a careful comparison needs sits further in: the model and its
// retraining (section 3), the baseline that matches the other source and the
// small-object result (section 5), and the limits (section 6). An answer
// written from pages 1-2 cannot contain them. Half the pages are appendices,
// as in a long preprint.
//
// The PDF has no bookmarks, so the viewer has to find the sections by their
// numbered headings.
//
// Usage: node scripts/build-long-paper-fixture.mjs [--browser <path>]
// Prints the HTML to PDF with a headless Chromium-family browser.
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";

const run = promisify(execFile);
const browserFlag = process.argv.indexOf("--browser");
const BROWSER = (browserFlag > 0 && process.argv[browserFlag + 1]) || process.env.ONHAND_TEST_BROWSER_BINARY || "/Applications/Helium.app/Contents/MacOS/Helium";
const OUT = fileURLToPath(new URL("../evals/fixtures/long-paper.pdf", import.meta.url));

// Hit ratio in percent, and bytes written to flash relative to admitting everything.
const TRACES = [
	{ name: "CDN-A", kind: "CDN", median: "24 KB", requests: "1.9 billion", hit: { all: 71.4, rand: 66.0, freq: 70.1, tide: 73.9 }, writes: { rand: 0.31, freq: 0.52, tide: 0.36 } },
	{ name: "CDN-B", kind: "CDN", median: "61 KB", requests: "1.2 billion", hit: { all: 64.2, rand: 58.9, freq: 63.0, tide: 66.3 }, writes: { rand: 0.30, freq: 0.55, tide: 0.37 } },
	{ name: "CDN-C", kind: "CDN", median: "110 KB", requests: "0.8 billion", hit: { all: 58.8, rand: 53.6, freq: 57.9, tide: 56.6 }, writes: { rand: 0.29, freq: 0.54, tide: 0.38 } },
	{ name: "KV-1", kind: "KV", median: "96 B", requests: "6.4 billion", hit: { all: 88.1, rand: 85.3, freq: 87.2, tide: 84.5 }, writes: { rand: 0.27, freq: 0.49, tide: 0.44 } },
	{ name: "KV-2", kind: "KV", median: "310 B", requests: "4.7 billion", hit: { all: 90.4, rand: 87.0, freq: 89.3, tide: 89.1 }, writes: { rand: 0.28, freq: 0.50, tide: 0.42 } },
];
const mean = (values) => values.reduce((sum, value) => sum + value, 0) / values.length;
const one = (value) => value.toFixed(1);
const cdn = TRACES.filter((trace) => trace.kind === "CDN");
const tideWrites = mean(TRACES.map((trace) => trace.writes.tide));
const randWrites = mean(TRACES.map((trace) => trace.writes.rand));
const fewerWrites = Math.round((1 - tideWrites) * 100);
const cdnGainOverRand = one(mean(cdn.map((trace) => trace.hit.tide - trace.hit.rand)));
const moreWritesThanRand = Math.round((tideWrites / randWrites - 1) * 100);

// A fixed wobble for the generated tables, so that every build gives the same file.
const wave = (seed) => Math.sin(seed * 12.9898) * Math.cos(seed * 4.1414);
const DAYS = [1, 2, 3, 4, 5, 6, 7];
const FEATURES = [
	"Object size", "Time since the key was last requested", "Requests counted by the ghost cache", "Tenant, from the key's prefix",
	"Hour of day", "Day of week", "Size of the tenant's previous object", "Time since the tenant's previous request", "Content type",
	"Key length", "Requests for the key's prefix in the last minute", "Time the fetch from the backing store took", "Whether the request carried a range",
	"Age of the object at the backing store", "Client region",
];

const p = (...text) => `<p>${text.join(" ")}</p>`;
const section = (title, ...body) => `<h2>${title}</h2>\n${body.join("\n")}`;
const sub = (title) => `<h3>${title}</h3>`;

const traceParagraph = (trace) => {
	const overAll = trace.hit.tide - trace.hit.all;
	const overRand = trace.hit.tide - trace.hit.rand;
	return p(
		`<b>${trace.name}.</b> The median object in ${trace.name} is ${trace.median} and the trace holds ${trace.requests} requests over seven days.`,
		`Admitting everything reaches a hit ratio of ${one(trace.hit.all)}%. RandAdmit-25 reaches ${one(trace.hit.rand)}% while writing ${Math.round(trace.writes.rand * 100)}% of the bytes,`,
		`and FreqAdmit reaches ${one(trace.hit.freq)}% while writing ${Math.round(trace.writes.freq * 100)}%.`,
		`TideCache reaches ${one(trace.hit.tide)}% while writing ${Math.round(trace.writes.tide * 100)}% of the bytes:`,
		`${one(Math.abs(overAll))} points ${overAll >= 0 ? "above" : "below"} admitting everything and ${one(Math.abs(overRand))} points ${overRand >= 0 ? "above" : "below"} RandAdmit-25.`,
		trace.kind === "CDN"
			? "The objects that the model turns away here are large bodies that are requested once and never again, which a coin flip admits a quarter of the time."
			: trace.name === "KV-1"
				? "This is the one trace where the coin flip wins. The objects are so small that the model has little to tell them apart by, and the DRAM its ghost entries take would have held more of them in the in-memory tier; we return to this in Section 6."
				: "With a median a little over three hundred bytes the model has enough signal again, and the gap to the coin flip reopens.",
	);
};

const table = (head, rows) => `<table><thead><tr>${head.map((cell) => `<th>${cell}</th>`).join("")}</tr></thead><tbody>${rows.map((row) => `<tr>${row.map((cell) => `<td>${cell}</td>`).join("")}</tr>`).join("")}</tbody></table>`;

const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>TideCache: Learned Admission for Flash Caches</title>
<style>
@page { size: Letter; margin: 1in; }
body { font: 10.5pt/1.42 Georgia, "Times New Roman", serif; color: #111; }
h1 { font-size: 17pt; line-height: 1.25; text-align: center; margin: 0 0 6pt; }
.authors { text-align: center; margin: 0 0 14pt; font-size: 10pt; }
h2 { font-size: 12.5pt; margin: 0 0 7pt; break-before: page; }
h2.flow { break-before: auto; margin-top: 12pt; }
h3 { font-size: 10.5pt; margin: 11pt 0 3pt; }
p { margin: 0 0 7pt; text-align: justify; }
.abstract { margin: 0 0.35in 4pt; font-size: 10pt; }
table { border-collapse: collapse; width: 100%; font-size: 9.5pt; margin: 8pt 0; }
th, td { border-bottom: 0.5pt solid #777; padding: 2.5pt 6pt; text-align: left; }
.fixture { font-size: 9.5pt; color: #555; margin-top: 24pt; }
</style></head><body>
<h1>TideCache: Learned Admission for Flash-Backed Key-Value Caches</h1>
<p class="authors">Mara Ilves, Tobias Renko, Asha Vardhan, Lien Okoro<br>Harbor Systems Lab</p>

<h2 class="flow">Abstract</h2>
<div class="abstract">
${p(
	"Flash caches wear out by being written, and most of what a cache writes is never read again.",
	"We present TideCache, a flash-backed key-value cache that learns which objects are worth writing before it writes them.",
	"TideCache scores each candidate with a small learned model and admits only those likely to be read again, under a write budget set by the operator.",
	`Across five production traces it writes ${fewerWrites}% fewer bytes to flash than a cache that admits everything, while keeping the hit ratio competitive.`,
	"We describe the design, an implementation on a log-structured store, and what we learned from running it.",
)}
</div>

<h2 class="flow">1 Introduction</h2>
${p(
	"Large caching tiers moved from DRAM to flash because flash is an order of magnitude cheaper per byte, and a cache that is ten times larger serves more requests from the cache.",
	"The price is endurance. A flash device is rated for a number of full drive writes per day over its warranty, and a cache is the most write-hungry tenant a device can have: every miss is followed by a write, and every eviction makes room for another.",
	"Operators respond by buying devices with more endurance than the workload should need, or by throttling the cache until it stops being useful.",
)}
${p(
	"The arithmetic is unforgiving. A 2 TB device rated for three drive writes per day may absorb 6 TB of writes each day. A cache that serves 40,000 misses per second with a mean object of 30 KB wants to write 1.2 GB every second, about 100 TB a day, which is seventeen times what the device allows.",
	"No amount of tuning inside the device closes a gap of that size. Either the device is replaced long before its warranty ends, or the cache is told to write less.",
	"Telling a cache to write less is usually done bluntly: a rate limiter in front of the flash tier drops candidates once the day's allowance is spent, whatever those candidates are. The cache then spends its mornings filling up and its afternoons refusing everything, and the hit ratio follows the clock instead of the workload.",
)}
${p(
	"A cache that must write less should choose what it writes. That is the subject of this paper.",
	"We start from an observation that anyone who has replayed a cache trace will recognise: requests are heavily skewed, and the skew has a long tail of objects that are asked for once.",
	"A photograph attached to a message is fetched by its recipients within the hour and never again. A build artefact is downloaded by one continuous-integration run. A page of search results for an unusual query is rendered once.",
	"Writing such an object to flash costs exactly as much endurance as writing the front page of a news site, and returns nothing.",
)}
${p(
	"The waste is easy to see in traces. In the content-delivery traces we study, more than half of the objects written to flash are never requested again before they are evicted.",
	"Each of those writes spent endurance and bought nothing. An admission policy decides, at the moment of a miss, whether the object should be written at all.",
	"The policy has to be cheap, because it runs on every miss, and it has to be right often enough that the reads it gives up are worth less than the writes it saves.",
)}
${p(
	"Existing admission policies are simple by design. Some admit a fixed fraction of candidates. Some keep a compact estimate of how often each key has been seen and admit the ones seen before.",
	"These policies are robust and nearly free, and they leave signal unused: the size of an object, how long ago its key was last seen, and which tenant it belongs to all say something about whether it will come back.",
)}
${p(
	"Using more signal is harder than it sounds, for three reasons. The first is time: the decision is made on the request path, once per miss, and a decision that costs more than the lookup it is meant to save has defeated its purpose.",
	"The second is feedback. A cache sees what became of the objects it admitted. It does not see what would have become of the ones it turned away, so the obvious training data describes only the choices the current policy already makes.",
	"The third is change. Popular content turns over, tenants come and go, and a policy fitted to last week's traffic is judged on this week's.",
)}
${p(
	"TideCache uses that signal. It treats admission as a prediction problem, trains a small model on the cache's own history, and ties the admission decision to a write budget, so that an operator states how much the device may be written and the cache does the best it can within that.",
	"It is built as an addition to an existing segment-structured cache: the store, its eviction and its clients are unchanged, and the policy can be switched off at run time, at which point the cache behaves as it did before.",
	"We ran it in shadow mode beside a production cache for three months before trusting it with admissions, and the design in this paper is the one that survived that period.",
)}
${p(
	"Our results are mixed in an instructive way. Where the workload is dominated by objects worth telling apart, a learned policy saves most of the writes at little cost in hits. Where it is not, the simple policies that are deployed today hold their ground, and we say so.",
	"We believe the negative results are as useful to an operator as the positive ones, and we report both with the same care.",
	"This paper makes three contributions:",
)}
${p("<b>A learned admission policy</b> that scores each candidate from a handful of features available at the time of the miss, at a cost low enough to run inline (Section 3).")}
${p("<b>A training pipeline</b> that derives its labels from the cache's own history, with no offline oracle and no change to the clients (Section 3).")}
${p(`<b>An evaluation</b> on five production traces from two services, against three baseline policies, which shows ${fewerWrites}% fewer bytes written than admitting everything, and reports where the approach does not help (Sections 5 and 6).`)}
${p(
	"The rest of the paper is organised as follows. Section 2 gives the background on flash caches and on admission. Section 3 describes the design and Section 4 the implementation.",
	"Section 5 evaluates TideCache, Section 6 discusses its limits, and Section 7 concludes.",
)}

${section(
	"2 Background and Related Work",
	p(
		"A flash cache sits between an in-memory tier and the backing store. A request that misses in memory is looked up on flash; a request that misses on flash goes to the backing store, and the fetched object becomes a candidate for the flash tier.",
		"Because flash cannot be overwritten in place, practical designs write objects in large sequential segments and reclaim whole segments at a time, which keeps the device's own garbage collection out of the way.",
	),
	p(
		"Two decisions shape such a cache. Eviction decides what leaves when space runs out. With segment-structured storage, eviction is close to first-in-first-out, sometimes with reinsertion of objects that were read while they waited.",
		"Admission decides what enters. Eviction policy has been studied for decades; admission matters more on flash than it ever did in memory, because on flash the act of entering is what costs.",
	),
	p(
		"The wear a device suffers is counted in bytes. The operator's figure of merit is drive writes per day: the bytes written in a day divided by the capacity of the device.",
		"Device-level write amplification multiplies whatever the cache writes, so a cache that halves its own writes more than halves the wear when it also lets the device's garbage collector idle.",
	),
	sub("Admitting everything"),
	p(
		"The simplest policy writes every candidate. It has the highest hit ratio a given eviction policy can reach and the highest write rate, and it is what a cache does when nobody has decided otherwise.",
		"We use it as the reference point for both axes: other policies are reported by the hit ratio they give up and the fraction of bytes they still write.",
	),
	sub("Probabilistic admission"),
	p(
		"Probabilistic admission writes each candidate with a fixed probability. An object that is requested often gets many chances and is eventually admitted; an object requested once is usually turned away.",
		"The policy keeps no state and costs one random draw, which is why it is widely deployed. Its weakness is that it cannot tell a one-time object from the first sighting of a popular one, so it delays the popular one by several misses and still admits a share of the one-time objects.",
	),
	sub("Frequency-based admission"),
	p(
		"Frequency-based admission keeps a compact sketch of how often keys have been seen recently and admits a candidate when its estimated frequency passes a threshold, or exceeds that of the object it would displace.",
		"It fixes the first weakness of the coin flip at the cost of a few bits per key, and it ages its counts so that old popularity fades. It looks only at frequency; an object's size, which decides how much endurance an admission costs, plays no part.",
	),
	sub("Learned policies"),
	p(
		"Learning has been applied to eviction, where a model predicts the next request time of each cached object, and to admission in content-delivery caches that sit in memory.",
		"Applying it to flash raises two questions that this paper takes up: where the training labels come from when the cache never sees what would have happened to an object it turned away, and whether the decision can be made cheaply enough to run on every miss.",
	),
)}

${section(
	"3 Design",
	p(
		"TideCache adds three parts to a segment-structured flash cache: a scoring model that runs on every candidate, a ghost cache that records what happened to the keys the cache let go of, and a controller that turns scores into decisions under a write budget.",
		"Figure 1 would show them; we describe each in turn.",
	),
	sub("3.1 Features"),
	p(
		"A candidate is scored from four features, all of which are at hand when the miss is served. The first is the object's size in bytes. The second is the time since the key was last requested, read from the ghost cache, or a sentinel when the key is not there.",
		"The third is the number of requests for the key that the ghost cache has counted. The fourth is a tenant identifier taken from the key's prefix, which lets one model serve a cache shared by services with different habits.",
	),
	p(
		"We tried eleven further features, including the hour of day and the size of the previous object from the same tenant. None moved the hit ratio by more than a tenth of a point, and each added a cache line to the lookup, so we left them out.",
	),
	sub("3.2 Model"),
	p(
		"The model is a gradient-boosted ensemble of 40 decision trees of depth 4. It outputs the probability that the candidate, if admitted, would be read at least twice before it is evicted.",
		"We chose boosted trees over a neural network for one reason: cost. A tree ensemble of this size evaluates in about 14 microseconds on one core with no vector instructions, and its memory footprint is a few kilobytes.",
		"A two-layer network with the same accuracy took 90 microseconds per decision in our tests, which is more than the flash lookup it is meant to save.",
	),
	p(
		"Fourteen microseconds is still not free. It is spent on every miss, on the request path, before the response is returned to the in-memory tier. Section 5.4 measures what that does to tail latency.",
	),
	sub("3.3 Labels from a ghost cache"),
	p(
		"A cache learns what happened to the objects it admitted. It never learns what would have happened to the ones it turned away, and a model trained only on admitted objects inherits the mistakes of the policy that admitted them.",
		"TideCache therefore keeps a ghost cache in DRAM: a table of keys, with no values, for objects that were rejected or evicted. Each entry is 24 bytes and holds a key hash, the time of the last request and a small request count.",
	),
	p(
		"The ghost cache is sized to hold as many keys as the flash tier holds objects. With content-delivery objects this is small, about 1.1 GB of DRAM per terabyte of flash at the object sizes in our traces.",
		"With small objects it is not: the entry does not shrink with the object, so the DRAM grows with the object count. We come back to this cost in Section 6.",
	),
	p(
		"A training example is produced when a ghost entry ages out. Its label is positive if the key was requested at least twice more during the time a real object would have stayed on flash, and negative otherwise.",
		"This gives labels for rejected and admitted objects alike, from the cache's own traffic, with no oracle.",
	),
	sub("3.4 Retraining"),
	p(
		"The model is retrained offline every 6 hours on the examples from the trailing 24 hours, and the new trees are swapped in atomically. Training takes under four minutes on one core for the largest trace.",
		"Six hours is a compromise. Shorter intervals track the workload more closely and cost more compute; in our traces the popularity of content shifts over days, and going from six hours to one hour changed the hit ratio by less than 0.2 points.",
		"The interval is also the model's blind spot: a workload that changes faster than the model is retrained is served by a stale model until the next round. Section 6 quantifies this with an abrupt shift.",
	),
	sub("3.5 Admission under a write budget"),
	p(
		"A score becomes a decision by comparison with a threshold. Rather than fix the threshold, the operator states a write budget in drive writes per day; our deployments use 3.",
		"A controller measures the bytes written over the last minute and moves the threshold up when the cache is over budget and down when it is under, so the cache spends the endurance it is allowed and no more.",
		"When the model is unsure about everything, as it is for the first hours after a cold start, the controller degrades to something close to probabilistic admission at whatever rate fits the budget.",
	),
)}

${section(
	"4 Implementation",
	p(
		"TideCache is 4,200 lines of Rust on top of an existing log-structured flash store. The store writes 16 MB segments and reclaims the oldest one when space runs out, reinserting objects that were read since they were written.",
		"The index is set-associative with eight slots per set and is kept in DRAM at about 4 bytes per object.",
	),
	p(
		"The trees are compiled into flat tables at load time, so that scoring is a fixed number of array reads with no pointer chasing. The ghost cache is a separate open-addressed table with its own clock hand.",
		"Training runs in a sidecar process that reads examples from a ring buffer shared with the cache; a crash of the sidecar leaves the cache running on its current model.",
	),
	p(
		"The admission path adds one ghost lookup and one model evaluation to a miss. Nothing is added to the hit path.",
		"All of the experiments below run on a 32-core server with 256 GB of DRAM and a 2 TB flash device rated for 3 drive writes per day.",
	),
)}

${section(
	"5 Evaluation",
	p(
		"We ask four questions. How many writes does TideCache save, and what does it pay for them in hit ratio (5.2)? How does it compare with the simple policies that are deployed today (5.3)? What does scoring cost on the request path (5.4)? And how much DRAM does it need (5.5)?",
	),
	sub("5.1 Setup"),
	p(
		"We replay five week-long production traces from two services. CDN-A, CDN-B and CDN-C come from three regions of a content-delivery network; their median objects are 24 KB, 61 KB and 110 KB.",
		"KV-1 and KV-2 come from a key-value service that stores session state and feature flags; their median objects are 96 bytes and 310 bytes.",
		"The flash tier is sized to hold a tenth of each trace's unique bytes.",
	),
	p(
		"We compare against three baselines. <b>AdmitAll</b> writes every candidate. <b>RandAdmit-25</b> is probabilistic admission with a probability of 0.25, the setting most commonly used in the deployments we know of.",
		"<b>FreqAdmit</b> keeps a four-bit frequency sketch with periodic aging and admits a candidate that has been seen at least twice.",
		"All four policies share the same store, the same eviction with reinsertion, and the same in-memory tier.",
	),
	sub("5.2 Writes and hit ratio"),
	p(
		`Averaged over the five traces, TideCache writes ${Math.round(tideWrites * 100)}% of the bytes that AdmitAll writes, a reduction of ${fewerWrites}%.`,
		"The hit ratio it pays depends on the trace, and the per-trace results follow.",
	),
	...TRACES.map(traceParagraph),
	sub("5.3 Against the deployed policies"),
	p(
		`RandAdmit-25 is the stronger baseline on writes: it writes ${Math.round(randWrites * 100)}% of AdmitAll's bytes on average, fewer than any other policy we measured, TideCache included. TideCache writes about ${moreWritesThanRand}% more bytes than RandAdmit-25.`,
		`What TideCache buys with those bytes is hit ratio: on the three content-delivery traces it is ${cdnGainOverRand} points above RandAdmit-25 on average.`,
		"On KV-2 it is 2.1 points above. On KV-1 it is 0.8 points below.",
	),
	p(
		"FreqAdmit sits between the two. It keeps nearly all of AdmitAll's hit ratio and writes about half of its bytes.",
		"An operator who needs a moderate reduction and no model to run should use it. TideCache is for the operator whose write budget is tighter than FreqAdmit can meet and whose objects are large enough to be worth telling apart.",
	),
	sub("5.4 Cost on the request path"),
	p(
		"Scoring takes 14 microseconds per candidate. On CDN-A the 99th-percentile latency of a miss that ends in an admission rose from 212 to 227 microseconds, an increase of 7%; median latency rose by under 1%, and hits are unaffected.",
		"For comparison, RandAdmit-25 decides in about 20 nanoseconds. For a cache in front of a backing store that answers in milliseconds the difference is lost in the noise; for a cache in front of a fast local store it is not.",
	),
	sub("5.5 Memory"),
	p(
		"The ghost cache takes 1.1 GB of DRAM per terabyte of flash on the content-delivery traces. On KV-1, where a terabyte holds about ten billion objects, a ghost cache sized by the same rule would need more DRAM than the server has, and we capped it at 48 GB.",
		"The cap means the ghost cache forgets keys before their labels are known, which is part of why the model does poorly there.",
	),
)}

${section(
	"6 Limitations",
	p(
		"<b>Small objects.</b> TideCache does not help when objects are small. Below about 200 bytes, the 24-byte ghost entry is a large fraction of the object it describes, the features carry little signal, and the DRAM spent on ghost entries would serve more requests as plain cache.",
		"On KV-1 the result is a hit ratio below that of a coin flip. We do not recommend TideCache for workloads whose median object is under 200 bytes; probabilistic or frequency-based admission, combined with a set-structured layout for small objects, is the better choice there.",
	),
	p(
		"<b>Workload shifts.</b> The model is retrained every six hours. When we spliced the second half of CDN-B onto the first half of CDN-A, an abrupt change of workload, the hit ratio fell 9 points below RandAdmit-25 and stayed there for about three hours, until the next retraining.",
		"A policy with no model has no such window. Detecting a shift and falling back to probabilistic admission until the model has caught up would close most of it; we have not built that.",
	),
	p(
		"<b>Memory.</b> The ghost cache is DRAM that a deployment has to provision. It is modest for large objects and prohibitive for small ones, as Section 5.5 shows.",
	),
	p(
		"<b>Scale of the evaluation.</b> All experiments use one server and one 2 TB device. We have not measured TideCache on larger devices, on zoned devices, or with more than one tenant mix per cache, and the traces come from two services run by one organisation.",
	),
)}

${section(
	"7 Conclusion",
	p(
		"Admission is where a flash cache decides how fast it wears out. TideCache makes that decision with a small model trained on the cache's own history and spends the endurance an operator allows.",
		`It writes ${fewerWrites}% fewer bytes than admitting everything and, for large objects, keeps more of the hit ratio than the simple policies do.`,
		"For small objects, and for workloads that change faster than a model can be retrained, the simple policies remain the better choice.",
	),
)}

${section(
	"Appendix A Model and Controller Settings",
	table(["Setting", "Value"], [
		["Trees", "40"], ["Tree depth", "4"], ["Learning rate", "0.1"], ["Label", "read at least twice before eviction"],
		["Training window", "trailing 24 hours"], ["Retraining interval", "6 hours"], ["Ghost entry", "24 bytes"],
		["Controller period", "1 minute"], ["Write budget", "3 drive writes per day"], ["Segment size", "16 MB"],
	]),
)}

${section(
	"Appendix B Results by Trace",
	table(["Trace", "Median object", "AdmitAll hit %", "RandAdmit-25 hit %", "FreqAdmit hit %", "TideCache hit %", "TideCache bytes written"],
		TRACES.map((trace) => [trace.name, trace.median, one(trace.hit.all), one(trace.hit.rand), one(trace.hit.freq), one(trace.hit.tide), `${Math.round(trace.writes.tide * 100)}%`])),
)}

${section(
	"Appendix C Daily Results",
	p("Hit ratio of each policy on each day of each trace, in percent. Day 1 starts with an empty flash tier, which is why it is the lowest day for every policy."),
	...TRACES.map((trace, traceIndex) => table(
		[`${trace.name}, day`, "AdmitAll", "RandAdmit-25", "FreqAdmit", "TideCache", "TideCache bytes written"],
		DAYS.map((day) => {
			const warm = day === 1 ? -6.5 : day === 2 ? -1.2 : 0;
			const wobble = (offset) => wave(traceIndex * 7 + day + offset) * 0.6;
			return [
				`Day ${day}`,
				one(trace.hit.all + warm + wobble(0)), one(trace.hit.rand + warm * 1.3 + wobble(1)), one(trace.hit.freq + warm * 1.1 + wobble(2)),
				one(trace.hit.tide + (day === 1 ? warm * 1.6 : warm) + wobble(3)), `${Math.round((trace.writes.tide + wave(traceIndex + day) * 0.02) * 100)}%`,
			];
		}),
	)),
)}

${section(
	"Appendix D Candidate Features",
	p("The fifteen features we evaluated, with the change in hit ratio and in bytes written on CDN-A when each is added to a model that has only the object's size. The first four are the ones TideCache uses."),
	table(["Feature", "Hit ratio change (points)", "Bytes written change", "Cost per lookup"], FEATURES.map((feature, index) => [
		feature, index < 4 ? `+${one([0, 2.9, 1.7, 0.6][index])}` : `+${(0.02 + Math.abs(wave(index)) * 0.08).toFixed(2)}`,
		index < 4 ? `${[0, -11, -6, -2][index]}%` : `${wave(index + 3) > 0 ? "-" : "+"}${(Math.abs(wave(index + 5)) * 0.9).toFixed(1)}%`, index < 4 ? "none" : "one cache line",
	])),
)}

${section(
	"Appendix E Sensitivity to the Write Budget",
	p("Hit ratio of TideCache, in percent, as the write budget is varied. At one drive write per day the controller raises the threshold until only the surest candidates are written; at five the cache admits nearly everything the model does not reject outright."),
	table(["Trace", "1 drive write per day", "2", "3 (default)", "5"], TRACES.map((trace, index) => [
		trace.name, one(trace.hit.tide - 5.8 - index * 0.3), one(trace.hit.tide - 1.9), one(trace.hit.tide), one(trace.hit.tide + 0.7 + (index % 2) * 0.2),
	])),
	p("The share of AdmitAll's bytes that TideCache writes at each budget."),
	table(["Trace", "1 drive write per day", "2", "3 (default)", "5"], TRACES.map((trace) => [
		trace.name, `${Math.round(trace.writes.tide * 100 * 0.36)}%`, `${Math.round(trace.writes.tide * 100 * 0.69)}%`, `${Math.round(trace.writes.tide * 100)}%`, `${Math.round(trace.writes.tide * 100 * 1.52)}%`,
	])),
)}

${section(
	"Appendix F Model Size",
	p("Hit ratio on CDN-A, in percent, for ensembles of different sizes, with the time one decision takes on one core."),
	table(["Trees", "Depth", "Hit ratio", "Time per decision"], [[10, 3, 71.8, 4], [20, 4, 73.0, 8], [40, 4, 73.9, 14], [80, 4, 74.0, 27], [160, 6, 74.1, 71]].map(([trees, depth, hit, time]) => [trees, depth, one(hit), `${time} microseconds`])),
	p("Past 40 trees the hit ratio no longer moves and the time per decision keeps growing, which is why the deployed model stops there."),
)}

${section(
	"Appendix G Hours After a Workload Shift",
	p("Hit ratio, in percent, in each hour after the splice described in Section 6. The model is retrained at hour 3."),
	table(["Hour", "RandAdmit-25", "TideCache", "Difference (points)"], Array.from({ length: 12 }, (_, hour) => {
		const rand = 58.9 + wave(hour) * 0.4;
		const gap = hour < 3 ? -9 + hour * 0.3 : Math.min(7.4, -1.5 + (hour - 3) * 1.6);
		return [hour + 1, one(rand), one(rand + gap), `${gap >= 0 ? "+" : ""}${one(gap)}`];
	})),
	`<p class="fixture">Test document for Onhand's evals. The system, the authors, the traces and the numbers are invented.</p>`,
)}
</body></html>`;

const work = await mkdtemp(join(tmpdir(), "onhand-long-paper-"));
try {
	const source = join(work, "long-paper.html");
	await writeFile(source, html);
	await run(BROWSER, [
		"--headless=new", "--disable-gpu", "--no-first-run", `--user-data-dir=${join(work, "profile")}`,
		"--no-pdf-header-footer", `--print-to-pdf=${OUT}`, pathToFileURL(source).href,
	], { timeout: 120000 });
	const bytes = (await readFile(OUT)).length;
	console.log(`Wrote ${OUT} (${Math.round(bytes / 1024)} KB)`);
	console.log(`Headline figures: ${fewerWrites}% fewer bytes than admitting everything; ${moreWritesThanRand}% more than RandAdmit-25; +${cdnGainOverRand} points over RandAdmit-25 on the CDN traces.`);
} finally {
	await rm(work, { recursive: true, force: true });
}
