import { DurableObject } from "cloudflare:workers";
import { DailyCostLedger } from "./daily-cost-ledger.mjs";

export { default } from "./index.mjs";

export class FreeTierCostLedger extends DurableObject {
	constructor(ctx, env) {
		super(ctx, env);
		this.ledger = new DailyCostLedger(this.ctx.storage, this.env);
	}

	total(day) { return this.ledger.total(day); }
	spend(day) { return this.ledger.spend(day); }
	record(entry) { return this.ledger.record(entry); }
	increment(entry) { return this.ledger.increment(entry); }
	admit(entry) { return this.ledger.admit(entry); }
	hold(entry) { return this.ledger.hold(entry); }
	usage(entry) { return this.ledger.usage(entry); }
	addExtra(entry) { return this.ledger.addExtra(entry); }
	observe(entry) { return this.ledger.observe(entry); }
	settle(entry) { return this.ledger.settle(entry); }
	alarm() { return this.ledger.alarm(); }
}
