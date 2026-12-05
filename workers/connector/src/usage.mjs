// What Onhand Free asks the relay: does this request come from a browser
// signed in to an Onhand account? A signed-in browser gets a higher daily
// limit there (workers/free-tier, docs/FREE_TIER.md).
//
// The question is asked over a service binding (the UsageAccounts entrypoint
// in index.mjs), which no address on the internet reaches. Onhand Free passes
// on what the browser sent with its request: the browser's id and a signature
// made with the hash of its key (connector/mcp-core.mjs says how). The answer
// is a name for the account that says nothing about it, the same every time
// for the same account, so Onhand Free can keep one day's count for a person
// across their browsers. No email address, key or page leaves the relay.
import { USAGE_PROOF_PATTERN, usageDay, usageProof } from "../../../connector/mcp-core.mjs";
import { browserById, sameText, sha256Hex } from "./accounts.mjs";

const ACCOUNT_NAME_PREFIX = "onhand-free-usage-account:";

// { account } for a browser that is on an account and signed the request
// today (or within a day of it), or null.
export async function usageAccount(db, browserId, proof, now = Date.now()) {
	if (!USAGE_PROOF_PATTERN.test(String(proof || ""))) return null;
	const browser = await browserById(db, browserId);
	if (!browser) return null;
	const today = usageDay(now);
	for (const day of [today, today - 1, today + 1]) {
		if (sameText(proof, await usageProof(browser.keyHash, browser.id, day))) return { account: (await sha256Hex(`${ACCOUNT_NAME_PREFIX}${browser.userId}`)).slice(0, 32) };
	}
	return null;
}
