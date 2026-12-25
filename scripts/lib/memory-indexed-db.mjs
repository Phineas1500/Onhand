// An IndexedDB for Node, as much of it as Onhand's storage uses, that counts
// what is read. It keeps to the rules that storage code goes wrong on:
// - values are copied in and out;
// - a transaction that writes keeps others off its stores, commits by itself
//   once it has nothing left to do, and then takes no more requests;
// - it takes requests only where it was made and in its own callbacks, not
//   after a wait for something else;
// - an aborted transaction leaves nothing behind;
// - an index leaves out records that do not have its field;
// - a database cannot be opened with a version below its own.

const compare = (left, right) => (left < right ? -1 : left > right ? 1 : 0);

class MemoryKeyRange {
	constructor(lower, upper, lowerOpen = false, upperOpen = false) { Object.assign(this, { lower, upper, lowerOpen, upperOpen }); }
	static only(key) { return new MemoryKeyRange(key, key); }
	static bound(lower, upper, lowerOpen, upperOpen) { return new MemoryKeyRange(lower, upper, lowerOpen, upperOpen); }
	static lowerBound(lower, open) { return new MemoryKeyRange(lower, undefined, open); }
	includes(key) {
		if (this.lower !== undefined && (this.lowerOpen ? compare(key, this.lower) <= 0 : compare(key, this.lower) < 0)) return false;
		return this.upper === undefined || (this.upperOpen ? compare(key, this.upper) < 0 : compare(key, this.upper) <= 0);
	}
}

const inRange = (range, key) => range == null || (range instanceof MemoryKeyRange ? range.includes(key) : key === range);

// `disk` outlives the runtimes that use it, as a profile outlives its worker.
export function createMemoryIndexedDb(disk = new Map()) {
	const log = [];
	// Set by a test: `kill` stops everything where it is, as when the browser
	// closes; `fail` may throw for a request.
	const control = { kill: null, fail: null, dead: false };
	const running = new Set();
	const waiting = [];

	const startWaiting = () => {
		for (const transaction of [...waiting]) {
			const clashes = [...running, ...waiting.slice(0, waiting.indexOf(transaction))].some((other) =>
				(other.mode !== "readonly" || transaction.mode !== "readonly") && other.names.some((name) => transaction.names.includes(name)));
			if (clashes) continue;
			waiting.splice(waiting.indexOf(transaction), 1);
			running.add(transaction);
			transaction.begin();
		}
	};

	class Transaction {
		constructor(database, names, mode) {
			Object.assign(this, { database, names, mode, queue: [], error: null, state: "waiting", writes: new Map(names.map((name) => [name, new Map()])) });
			waiting.push(this);
			queueMicrotask(startWaiting);
			this.takesRequests();
		}
		// Until every promise that is settled by then has run, as in a browser: a
		// tick that is asked for from a microtask comes after all microtasks.
		takesRequests() { this.open = true; queueMicrotask(() => process.nextTick(() => { this.open = false; })); }
		begin() { this.state = "active"; setImmediate(() => this.turn()); }
		records(name) {
			const written = this.writes.get(name);
			return [...new Map([...this.database.stores.get(name).records, ...written])].filter(([, value]) => value !== undefined).sort(([left], [right]) => compare(left, right));
		}
		mustBeOpen() {
			if (this.state === "done" || !this.open) throw new DOMException("The transaction is not active.", "TransactionInactiveError");
		}
		request(kind, name, run) {
			this.mustBeOpen();
			const request = {};
			this.queue.push({ request, kind, name, run });
			return request;
		}
		// One request a turn, so that what its callback does is settled before the next.
		turn() {
			if (control.dead || this.state === "done") return;
			const next = this.queue.shift();
			if (!next) { this.commit(); return; }
			const { request, kind, name, run } = next;
			if (control.kill?.({ kind, name, mode: this.mode })) { control.dead = true; return; }
			try {
				const failure = control.fail?.({ kind, name, mode: this.mode, key: run.key });
				if (failure) throw failure;
				request.result = run();
			} catch (error) {
				request.error = error;
				request.onerror?.({ target: request });
				this.error = error;
				this.abort();
				return;
			}
			this.takesRequests();
			request.onsuccess?.({ target: request });
			setImmediate(() => this.turn());
		}
		commit() {
			const failure = this.mode === "readwrite" && control.fail?.({ kind: "commit", mode: this.mode });
			if (failure) { this.error = failure; this.abort(); return; }
			for (const [name, written] of this.writes) {
				const { records } = this.database.stores.get(name);
				for (const [key, value] of written) value === undefined ? records.delete(key) : records.set(key, value);
			}
			this.finish();
			this.oncomplete?.();
		}
		abort() {
			if (this.state === "done") throw new DOMException("The transaction has finished.", "InvalidStateError");
			const left = this.queue.splice(0);
			this.finish();
			for (const { request } of left) { request.error = new DOMException("The transaction was aborted.", "AbortError"); request.onerror?.({ target: request }); }
			this.onabort?.();
		}
		finish() { this.state = "done"; running.delete(this); queueMicrotask(startWaiting); }
		objectStore(name) {
			if (!this.names.includes(name)) throw new DOMException(`${name} is not in this transaction.`, "NotFoundError");
			const { keyPath, indexes } = this.database.stores.get(name);
			const note = (kind, rows) => log.push({ store: name, kind, mode: this.mode, keys: rows.map(([key]) => key), values: ["get", "getAll", "openCursor"].includes(kind) });
			const ask = (kind, run, key) => this.request(kind, name, Object.assign(run, { key }));
			const read = (kind, select, answer, key) => ask(kind, () => { const rows = select(); note(kind, rows); return answer(rows); }, key);
			const writable = () => { if (this.mode === "readonly") throw new DOMException("The transaction is read-only.", "ReadOnlyError"); };
			const within = (range, limit) => () => this.records(name).filter(([key]) => inRange(range, key)).slice(0, limit);
			return {
				name,
				get: (key) => read("get", within(key), (rows) => structuredClone(rows[0]?.[1]), key),
				getAll: (range, limit) => read("getAll", within(range, limit), (rows) => rows.map(([, value]) => structuredClone(value))),
				getAllKeys: (range, limit) => read("getAllKeys", within(range, limit), (rows) => rows.map(([key]) => key)),
				put: (value) => {
					writable();
					const copy = structuredClone(value);
					return ask("put", () => { this.writes.get(name).set(copy[keyPath], copy); log.push({ store: name, kind: "put", keys: [copy[keyPath]] }); return copy[keyPath]; }, copy[keyPath]);
				},
				delete: (key) => { writable(); return ask("delete", () => { this.writes.get(name).set(key, undefined); log.push({ store: name, kind: "delete", keys: [key] }); }, key); },
				index: (indexName) => {
					const field = indexes.get(indexName);
					const rows = (range) => this.records(name).filter(([, value]) => value[field] != null && inRange(range, value[field])).sort((left, right) => compare(left[1][field], right[1][field]) || compare(left[0], right[0]));
					const walk = (kind, range, direction) => {
						let all = null;
						let at = 0;
						const step = () => {
							all ||= direction === "prev" ? rows(range).reverse() : rows(range);
							const row = all[at++];
							if (!row) return null;
							note(kind, [row]);
							return { key: row[1][field], primaryKey: row[0], ...(kind === "openCursor" ? { value: structuredClone(row[1]) } : {}), continue: () => { this.mustBeOpen(); this.queue.push({ request, kind, name, run: step }); } };
						};
						const request = ask(kind, step);
						return request;
					};
					return {
						getAllKeys: (range) => read("index.getAllKeys", () => rows(range), (found) => found.map(([key]) => key)),
						openKeyCursor: (range, direction) => walk("openKeyCursor", range, direction),
						openCursor: (range, direction) => walk("openCursor", range, direction),
					};
				},
			};
		}
	}

	const indexedDB = {
		open(name, version = 1) {
			const request = {};
			setImmediate(() => {
				if (control.dead) return;
				const database = disk.get(name) || { version: 0, stores: new Map() };
				if (version < database.version) {
					request.error = new DOMException("The requested version is less than the existing version.", "VersionError");
					request.onerror?.({ target: request });
					return;
				}
				disk.set(name, database);
				request.result = {
					objectStoreNames: { contains: (store) => database.stores.has(store) },
					createObjectStore(store, { keyPath }) {
						const created = { keyPath, indexes: new Map(), records: new Map() };
						database.stores.set(store, created);
						return { createIndex: (index, field) => created.indexes.set(index, field) };
					},
					transaction: (names, mode = "readonly") => new Transaction(database, [].concat(names), mode),
					close() {},
				};
				if (version > database.version) { database.version = version; request.onupgradeneeded?.({ target: request }); }
				request.onsuccess?.({ target: request });
			});
			return request;
		},
	};
	return { indexedDB, IDBKeyRange: MemoryKeyRange, log, control, disk };
}
