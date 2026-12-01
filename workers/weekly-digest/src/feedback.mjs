// Answers readers chose to send, read from the free-tier Worker's KV: the
// uninstall survey ("uninstall-feedback") and "Not helpful" on an answer
// ("answer-feedback"). Keys sort by the time they arrived (see
// handleUninstallFeedback and handleAnswerFeedback in the free-tier Worker).
const MAX_FEEDBACK = 50;

// The newest answers of one kind since a time, oldest first.
export async function listFeedback(kv, kind, since, { max = MAX_FEEDBACK } = {}) {
	if (!kv) return [];
	const startKey = `${kind}:${since.toISOString()}`;
	const names = [];
	let cursor;
	do {
		const page = await kv.list({ prefix: `${kind}:`, cursor });
		names.push(...page.keys.map((key) => key.name).filter((name) => name >= startKey));
		cursor = page.list_complete ? undefined : page.cursor;
	} while (cursor);
	const values = await Promise.all(names.sort().slice(-max).map((name) => kv.get(name, "json")));
	return values.filter(Boolean);
}
