import { fetchOpenRouterGenerationMetadata, reportedGenerationCost } from "./generation-metadata.mjs";

const RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_RECONCILIATION_ATTEMPTS = 12;
const RECONCILIATION_DELAY_MS = 15_000;
const REQUEST_LEASE_MS = 5 * 60_000;

function validAmount(value) {
	return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0;
}

// Each UTC request day is one coordination unit. SQLite-backed DO storage
// transactions serialize the read-modify-write across all Worker isolates.
// Kept independent of the platform base class for deterministic Node tests.
export class DailyCostLedger {
	constructor(storage, env) {
		this.storage = storage;
		this.env = env;
	}

	async initialize(day) {
		if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) throw new Error("Invalid accounting day");
		const savedDay = await this.storage.get("day");
		if (savedDay && savedDay !== day) throw new Error("Accounting day mismatch");
		if (savedDay) return;
		// Import the old total once, never overwrite newer DO charges with a stale
		// KV read. Rollout must first drain the old Worker (see FREE_TIER.md).
		const legacy = Number(await this.env.FREE_TIER_KV.get(`cost:${day}`));
		await this.storage.transaction(async (txn) => {
			if (await txn.get("day")) return;
			await txn.put({ day, total: Number.isFinite(legacy) && legacy > 0 ? legacy : 0 });
			await txn.setAlarm(Date.parse(`${day}T00:00:00Z`) + RETENTION_MS);
		});
	}

	async total(day) {
		await this.initialize(day);
		return (await this.storage.get("total")) || 0;
	}

	// The day's spend, and how much of it is new devices' (admit below), with
	// what their requests still running have set aside.
	async spend(day) {
		await this.initialize(day);
		return {
			total: (await this.storage.get("total")) || 0,
			newDevices: ((await this.storage.get("newTotal")) || 0) + ((await this.storage.get("newReserved")) || 0),
		};
	}

	// Where a count is kept in this day's storage. A kind of count added after
	// the ledger has nothing carried over from KV, and uses this alone.
	async counterStorageKey(key) {
		const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(key));
		return `counter:${[...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
	}

	// Counter imports are only seeds. Once present, the transaction's value wins
	// over stale legacy KV reads from another Worker isolate.
	async counterSeeds(keys) {
		return await Promise.all(keys.map(async (key) => {
			if (!key) return { storageKey: "", seed: 0 };
			const storageKey = await this.counterStorageKey(key);
			if (await this.storage.get(storageKey) !== undefined) return { storageKey, seed: 0 };
			const seed = Number(await this.env.FREE_TIER_KV.get(key));
			return { storageKey, seed: Number.isFinite(seed) && seed > 0 ? seed : 0 };
		}));
	}

	// eventId names one diagnostics event. The extension sends an event again
	// when no reply reached it, and the second copy must not be counted or
	// written twice. Ids are kept with the day's counter and go when it does.
	async increment({ day, key, cap, eventId = "" }) {
		await this.initialize(day);
		const [{ storageKey, seed }] = await this.counterSeeds([key]);
		return await this.storage.transaction(async (txn) => {
			const current = (await txn.get(storageKey)) ?? seed;
			if (eventId && (await txn.get(`event:${eventId}`))) return { allowed: true, current, duplicate: true };
			if (current >= cap) return { allowed: false, current };
			await txn.put(storageKey, current + 1);
			if (eventId) await txn.put(`event:${eventId}`, 1);
			return { allowed: true, current: current + 1 };
		});
	}

	// accountKey names the day's count for an Onhand account, when the request
	// comes from a signed-in browser. Such a request is counted twice, against
	// its device and against its account, and either count can refuse it: one
	// device gains nothing from many accounts, and one account nothing from
	// many devices.
	//
	// extraKey names how many times the account has added more calls to its
	// day (addExtra below), each adding extraSize to both of its limits.
	//
	// newDevice marks a request from a device that signed up a short while ago
	// and is not signed in to an account. Such requests share the day's budget
	// with everyone, and are also held to newDeviceCostCap together, a part of
	// it: however many devices are signed up in a day, the rest of the budget
	// stays for the devices that were there before and for signed-in ones.
	// Their spend and their holds are kept beside the day's (newTotal,
	// newReserved) and move with them in settle and record.
	async admit({ day, id, deviceHash, dailyKey, turnKey, dailyCap, turnCap, costCap, reserve, concurrencyCap, deviceConcurrencyCap, accountKey = "", accountCap = 0, extraKey = "", extraSize = 0, newDevice = false, newDeviceCostCap = Infinity }) {
		await this.initialize(day);
		if (!id || !deviceHash || !(reserve > 0) || !Number.isFinite(reserve)) throw new Error("Invalid admission");
		const [dailyCounter, turnCounter, accountCounter] = await this.counterSeeds([dailyKey, turnKey, accountKey]);
		const extraStorageKey = accountKey && extraKey && extraSize > 0 ? await this.counterStorageKey(extraKey) : "";
		return await this.storage.transaction(async (txn) => {
			const prior = await txn.get(`request:${id}`);
			if (prior) return prior.active && prior.expiresAt > Date.now()
				? { ...prior.admission, replayed: true }
				: { allowed: false, reason: "admission_expired" };
			const total = (await txn.get("total")) || 0;
			const reserved = (await txn.get("reserved")) || 0;
			const active = (await txn.get("active")) || 0;
			const deviceActive = (await txn.get(`active:${deviceHash}`)) || 0;
			const current = (await txn.get(dailyCounter.storageKey)) ?? dailyCounter.seed;
			const turnCurrent = turnKey ? (await txn.get(turnCounter.storageKey)) ?? turnCounter.seed : 0;
			const accountCurrent = accountKey ? (await txn.get(accountCounter.storageKey)) ?? accountCounter.seed : 0;
			if (total + reserved + reserve > costCap + 1e-10) return { allowed: false, reason: "daily_cost_cap", current: total + reserved, cap: costCap };
			const newReserved = newDevice ? (await txn.get("newReserved")) || 0 : 0;
			const newSpent = newDevice ? ((await txn.get("newTotal")) || 0) + newReserved : 0;
			if (newDevice && newSpent + reserve > newDeviceCostCap + 1e-10) return { allowed: false, reason: "new_device_cost_cap", current: newSpent, cap: newDeviceCostCap };
			const added = extraStorageKey ? ((await txn.get(extraStorageKey)) || 0) * extraSize : 0;
			if (current >= dailyCap + added) return { allowed: false, reason: "daily_request_cap", current, cap: dailyCap + added };
			if (accountKey && accountCurrent >= accountCap + added) return { allowed: false, reason: "daily_request_cap", current: accountCurrent, cap: accountCap + added };
			if (turnKey && turnCurrent >= turnCap) return { allowed: false, reason: "turn_model_call_cap", current: turnCurrent, cap: turnCap };
			if (active >= concurrencyCap || deviceActive >= deviceConcurrencyCap) return { allowed: false, reason: "concurrency_cap", current: active, cap: concurrencyCap };
			const expiresAt = Date.now() + REQUEST_LEASE_MS;
			const admission = { allowed: true, current: current + 1, turnCurrent: turnKey ? turnCurrent + 1 : 0, expiresAt };
			await txn.put({
				[`request:${id}`]: { day, id, deviceHash, reserve, active: true, expiresAt, generationId: "", admission, ...(newDevice ? { newDevice: true } : {}) },
				[`lease:${id}`]: expiresAt,
				[dailyCounter.storageKey]: current + 1,
				...(turnKey ? { [turnCounter.storageKey]: turnCurrent + 1 } : {}),
				...(accountKey ? { [accountCounter.storageKey]: accountCurrent + 1 } : {}),
				reserved: reserved + reserve, active: active + 1, [`active:${deviceHash}`]: deviceActive + 1,
				...(newDevice ? { newReserved: newReserved + reserve } : {}),
			});
			const alarm = await txn.getAlarm();
			if (alarm == null || alarm > expiresAt) await txn.setAlarm(expiresAt);
			return admission;
		});
	}

	// Sets `reserve` aside for spend that is not a chat admission (a classifier
	// call), in one transaction with the two budget checks. Calls that arrive
	// together cannot all pass on the same reading of the day, as they could
	// when the day was read first and charged afterwards. settle() turns the
	// hold into the charge. The row takes no place in the counts of requests
	// running at once (holdOnly). A hold whose call never reports back stays
	// held for the day, as a chat request's does (alarm, settle): what was
	// spent is not known, so the budget is not reopened.
	async hold({ day, id, reserve, costCap, newDevice = false, newDeviceCostCap = Infinity }) {
		await this.initialize(day);
		if (!id || typeof id !== "string" || id.length > 160 || !(reserve > 0) || !Number.isFinite(reserve)) throw new Error("Invalid hold");
		return await this.storage.transaction(async (txn) => {
			// The same hold asked for again (a retried call whose first answer was
			// lost) is the hold it already has.
			const prior = await txn.get(`request:${id}`);
			if (prior) return prior.holdOnly && prior.active && prior.expiresAt > Date.now()
				? { allowed: true, expiresAt: prior.expiresAt, replayed: true }
				: { allowed: false, reason: "admission_expired" };
			const total = (await txn.get("total")) || 0;
			const reserved = (await txn.get("reserved")) || 0;
			if (total + reserved + reserve > costCap + 1e-10) return { allowed: false, reason: "daily_cost_cap", current: total + reserved, cap: costCap };
			const newReserved = newDevice ? (await txn.get("newReserved")) || 0 : 0;
			const newSpent = newDevice ? ((await txn.get("newTotal")) || 0) + newReserved : 0;
			if (newDevice && newSpent + reserve > newDeviceCostCap + 1e-10) return { allowed: false, reason: "new_device_cost_cap", current: newSpent, cap: newDeviceCostCap };
			const expiresAt = Date.now() + REQUEST_LEASE_MS;
			await txn.put({
				[`request:${id}`]: { day, id, reserve, active: true, holdOnly: true, expiresAt, generationId: "", ...(newDevice ? { newDevice: true } : {}) },
				[`lease:${id}`]: expiresAt,
				reserved: reserved + reserve,
				...(newDevice ? { newReserved: newReserved + reserve } : {}),
			});
			const alarm = await txn.getAlarm();
			if (alarm == null || alarm > expiresAt) await txn.setAlarm(expiresAt);
			return { allowed: true, expiresAt };
		});
	}

	// How much of the day is used, without using any: the device's count and,
	// for a signed-in browser, its account's, and how many times the account
	// has added more calls today.
	async usage({ day, dailyKey, accountKey = "", extraKey = "" }) {
		await this.initialize(day);
		const [dailyCounter, accountCounter] = await this.counterSeeds([dailyKey, accountKey]);
		return {
			device: (await this.storage.get(dailyCounter.storageKey)) ?? dailyCounter.seed,
			account: accountKey ? (await this.storage.get(accountCounter.storageKey)) ?? accountCounter.seed : 0,
			extra: accountKey && extraKey ? (await this.storage.get(await this.counterStorageKey(extraKey))) || 0 : 0,
		};
	}

	// Adds more calls to an account's day: `size` more, at most `most` times a
	// day, and only once `share` of what the account has is used, so the
	// calls go to someone who has run short and not to whoever asks first. The
	// count is kept with the day's others and goes when they do.
	async addExtra({ day, dailyKey, accountKey, extraKey, cap, size, most, share }) {
		await this.initialize(day);
		if (!accountKey || !extraKey || !(cap > 0) || !(size > 0) || !(most > 0)) throw new Error("Invalid extra calls");
		const [dailyCounter, accountCounter] = await this.counterSeeds([dailyKey, accountKey]);
		const extraStorageKey = await this.counterStorageKey(extraKey);
		return await this.storage.transaction(async (txn) => {
			const device = (await txn.get(dailyCounter.storageKey)) ?? dailyCounter.seed;
			const account = (await txn.get(accountCounter.storageKey)) ?? accountCounter.seed;
			const extra = (await txn.get(extraStorageKey)) || 0;
			if (extra >= most) return { added: false, reason: "none_left", device, account, extra };
			if (Math.max(device, account) < (cap + extra * size) * share) return { added: false, reason: "not_near", device, account, extra };
			await txn.put(extraStorageKey, extra + 1);
			return { added: true, device, account, extra: extra + 1 };
		});
	}

	// Commit the provider identity before forwarding its first bytes. If the
	// Worker dies before finalization, the existing lease/intent can reconcile it.
	async observe({ day, id, generationId }) {
		await this.initialize(day);
		if (!generationId || typeof generationId !== "string" || generationId.length > 160) throw new Error("Invalid generation id");
		await this.storage.transaction(async (txn) => {
			const row = await txn.get(`request:${id}`);
			if (!row) throw new Error("Unknown admission");
			if (row.generationId && row.generationId !== generationId) throw new Error("Generation identity changed");
			row.generationId = generationId;
			await txn.put(`request:${id}`, row);
			if (!row.active && !row.resolved) {
				const pending = await txn.get(`pending:${id}`);
				await txn.put(`pending:${id}`, { ...pending, day, id, generationId, admission: true, attempts: pending?.attempts || 0 });
				await txn.delete(`unresolved:${id}`);
				const next = Date.now() + RECONCILIATION_DELAY_MS;
				const alarm = await txn.getAlarm();
				if (alarm == null || alarm > next) await txn.setAlarm(next);
			}
		});
	}

	async finishActive(txn, row) {
		if (!row.active) return;
		row.active = false;
		// A hold (hold above) was never counted among the requests running.
		if (!row.holdOnly) await txn.put({ active: Math.max(0, ((await txn.get("active")) || 0) - 1),
			[`active:${row.deviceHash}`]: Math.max(0, ((await txn.get(`active:${row.deviceHash}`)) || 0) - 1) });
		await txn.delete(`lease:${row.id}`);
	}

	async settle({ day, id, generationId = "", cost, resolved = false, noCharge = false, adjustmentPoint = null }) {
		await this.initialize(day);
		return await this.storage.transaction(async (txn) => {
			const row = await txn.get(`request:${id}`);
			if (!row) throw new Error("Unknown admission");
			if (generationId && row.generationId && generationId !== row.generationId) throw new Error("Generation identity changed");
			row.generationId ||= generationId;
			await this.finishActive(txn, row);
			const chargeId = row.generationId || id;
			const previous = (await txn.get(`charge:${chargeId}`)) || 0;
			// Usage can precede the provider ID. Move its provisional charge into
			// the generation's existing dedupe entry instead of charging it twice.
			const provisional = chargeId !== id ? (await txn.get(`charge:${id}`)) || 0 : 0;
			const amount = Math.max(previous, provisional, validAmount(cost));
			const delta = amount - previous - provisional;
			const total = ((await txn.get("total")) || 0) + delta;
			await txn.put({ [`charge:${chargeId}`]: amount, total });
			if (row.newDevice && delta) await txn.put("newTotal", Math.max(0, ((await txn.get("newTotal")) || 0) + delta));
			if (provisional) await txn.delete(`charge:${id}`);
			row.resolved ||= resolved || noCharge;
			// A known partial charge replaces only that much of the hold. Uncertain
			// outcomes cannot reopen the budget while provider metadata is missing.
			const remaining = row.resolved ? 0 : Math.max(0, row.reserve - amount);
			const oldHold = row.hold ?? row.reserve;
			await txn.put("reserved", Math.max(0, ((await txn.get("reserved")) || 0) + remaining - oldHold));
			if (row.newDevice) await txn.put("newReserved", Math.max(0, ((await txn.get("newReserved")) || 0) + remaining - oldHold));
			row.hold = remaining;
			await txn.put(`request:${id}`, row);
			if (!row.resolved && row.generationId) {
				const key = `pending:${id}`;
				const pending = await txn.get(key);
				await txn.put(key, { ...pending, day, id, generationId: row.generationId, admission: true, attempts: pending?.attempts || 0, adjustmentPoint: adjustmentPoint || pending?.adjustmentPoint || null });
				const next = Date.now() + RECONCILIATION_DELAY_MS;
				const alarm = await txn.getAlarm();
				if (alarm == null || alarm > next) await txn.setAlarm(next);
			} else if (row.resolved) {
				await txn.delete(`pending:${id}`);
				await txn.delete(`unresolved:${id}`);
			} else {
				await txn.put(`unresolved:${id}`, { day, id, reason: "missing_generation_id", reserve: remaining });
			}
			return { total, delta, reserved: (await txn.get("reserved")) || 0 };
		});
	}

	// newDevice: the charge is a new device's (admit above), for spend that
	// does not go through an admission.
	async record({ day, id, generationId = "", cost, reconcile = false, adjustmentPoint = null, newDevice = false }) {
		await this.initialize(day);
		if (!id || typeof id !== "string" || id.length > 160) throw new Error("Invalid accounting id");
		const amount = typeof cost === "number" && Number.isFinite(cost) && cost >= 0 ? cost : 0;
		return await this.storage.transaction(async (txn) => {
			const key = `charge:${id}`;
			const previous = (await txn.get(key)) || 0;
			const current = (await txn.get("total")) || 0;
			// Usage and generation metadata may arrive twice or out of order. Only
			// an increase for the same provider generation contributes to the total.
			const delta = Math.max(0, amount - previous);
			const total = current + delta;
			await txn.put({ [key]: Math.max(previous, amount), total });
			if (newDevice && delta) await txn.put("newTotal", ((await txn.get("newTotal")) || 0) + delta);
			const pendingKey = `pending:${id}`;
			if (reconcile && generationId) {
				const pending = await txn.get(pendingKey);
				if (!pending) {
					await txn.put(pendingKey, { day, id, generationId, attempts: 0, adjustmentPoint, ...(newDevice ? { newDevice: true } : {}) });
				}
				const alarm = await txn.getAlarm();
				const next = Date.now() + RECONCILIATION_DELAY_MS;
				if (alarm == null || alarm > next) await txn.setAlarm(next);
			} else await txn.delete(pendingKey);
			return { total, delta };
		});
	}

	async alarm() {
		const day = await this.storage.get("day");
		if (!day) return;
		const expiresAt = Date.parse(`${day}T00:00:00Z`) + RETENTION_MS;
		if (Date.now() >= expiresAt) {
			await this.storage.deleteAll();
			return;
		}
		// Schedule before external I/O: a process interruption must not orphan
		// pending generations. Alarms and record() may interleave at fetch awaits.
		await this.storage.setAlarm(Math.min(expiresAt, Date.now() + 60_000));
		const leases = await this.storage.list({ prefix: "lease:" });
		for (const [key, deadline] of leases) {
			if (deadline > Date.now()) continue;
			const id = key.slice("lease:".length);
			// settle reads the latest identity inside its transaction, so an
			// observe/finalize interleaving cannot erase an already resolved charge.
			await this.settle({ day, id });
		}
		const entries = await this.storage.list({ prefix: "pending:", limit: 25 });
		for (const [key, pending] of entries) {
			const metadata = await fetchOpenRouterGenerationMetadata(this.env, pending.generationId, 1);
			const cost = reportedGenerationCost(metadata);
			if (cost !== undefined) {
				const { delta } = pending.admission
					? await this.settle({ ...pending, cost, resolved: true })
					: await this.record({ ...pending, cost, reconcile: false });
				if (delta > 0 && pending.adjustmentPoint && this.env.ONHAND_ANALYTICS) {
					const point = structuredClone(pending.adjustmentPoint);
					point.doubles[0] = Date.now();
					point.doubles[9] = delta;
					try { this.env.ONHAND_ANALYTICS.writeDataPoint(point); } catch {}
				}
				continue;
			}
			await this.storage.transaction(async (txn) => {
				const current = await txn.get(key);
				// Another finalization may have resolved it while metadata was fetched.
				if (!current) return;
				current.attempts += 1;
				if (current.attempts >= MAX_RECONCILIATION_ATTEMPTS) {
					await txn.put(`unresolved:${pending.id}`, current);
					await txn.delete(key);
					console.error("free_tier_accounting_unresolved", pending.generationId);
				} else await txn.put(key, current);
			});
		}
		// Leaving the next alarm scheduled also handles a concurrently added entry;
		// empty days need only the retention cleanup alarm.
		await this.storage.transaction(async (txn) => {
			const pending = await txn.list({ prefix: "pending:", limit: 1 });
			const leases = await txn.list({ prefix: "lease:" });
			if (!pending.size) await txn.setAlarm(Math.min(expiresAt, ...leases.values()));
		});
	}
}
