// Weekly email digest of real Onhand Free usage, the usage dashboard, and two
// hourly checks that email when sign-ups jump and when OpenAI refuses the
// service's model calls (see docs/FREE_TIER_OPS.md).
import { EmailMessage } from "cloudflare:email";
import { handleDashboardRequest } from "./dashboard.mjs";
import { buildDigest, digestSql, featureDigestSql } from "./digest.mjs";
import { listFeedback } from "./feedback.mjs";
import { checkModelCalls } from "./model-call-alert.mjs";
import { checkSignUps } from "./sign-up-alert.mjs";

// The hourly trigger in wrangler.toml, as written there. Any other trigger
// is the weekly digest's.
const HOURLY_CHECKS_CRON = "17 * * * *";

async function queryUsage(env, sql) {
	const response = await fetch(`https://api.cloudflare.com/client/v4/accounts/${env.CLOUDFLARE_ACCOUNT_ID}/analytics_engine/sql`, {
		method: "POST",
		headers: { Authorization: `Bearer ${env.CLOUDFLARE_API_TOKEN}` },
		body: sql,
	});
	const text = await response.text();
	if (!response.ok) throw new Error(`Analytics Engine SQL failed (${response.status}): ${text.replace(/\s+/g, " ").slice(0, 300)}`);
	const parsed = JSON.parse(text);
	return Array.isArray(parsed.data) ? parsed.data : [];
}

function mimeMessage({ from, to, subject, text, name = "Onhand digest" }) {
	return [
		`From: ${name} <${from}>`,
		`To: ${to}`,
		`Subject: ${subject}`,
		`Date: ${new Date().toUTCString()}`,
		`Message-ID: <${crypto.randomUUID()}@useonhand.com>`,
		"MIME-Version: 1.0",
		'Content-Type: text/plain; charset="utf-8"',
		"Content-Transfer-Encoding: 8bit",
		"",
		text,
	].join("\r\n");
}

async function sendDigest(env) {
	const now = new Date();
	const dataset = env.ANALYTICS_DATASET || "onhand_events";
	const weekStart = new Date(now.getTime() - 7 * 86_400_000);
	const [rows, featureRows, feedback, answerFeedback] = await Promise.all([
		queryUsage(env, digestSql(dataset)),
		// The digest still goes out if this newer query fails.
		queryUsage(env, featureDigestSql(dataset)).catch(() => []),
		listFeedback(env.FREE_TIER_KV, "uninstall-feedback", weekStart),
		listFeedback(env.FREE_TIER_KV, "answer-feedback", weekStart).catch(() => []),
	]);
	const testDeviceHashes = String(env.TEST_DEVICE_HASHES || "").split(",").map((hash) => hash.trim()).filter(Boolean);
	const { subject, text } = buildDigest(rows, { now, testDeviceHashes, feedback, answerFeedback, featureRows });
	await env.DIGEST_EMAIL.send(new EmailMessage(env.DIGEST_FROM, env.DIGEST_TO, mimeMessage({ from: env.DIGEST_FROM, to: env.DIGEST_TO, subject, text })));
	return subject;
}

const sendAlert = (env) => ({ subject, text }) => env.DIGEST_EMAIL.send(new EmailMessage(env.DIGEST_FROM, env.DIGEST_TO, mimeMessage({ from: env.DIGEST_FROM, to: env.DIGEST_TO, subject, text, name: "Onhand alert" })));

// Looks at the last day's sign-ups and emails if they call for it (see
// sign-up-alert.mjs). Answers what it found, in counts.
async function checkSignUpsNow(env) {
	return await checkSignUps({
		env,
		dataset: env.ANALYTICS_DATASET || "onhand_events",
		query: (sql) => queryUsage(env, sql),
		kv: env.FREE_TIER_KV,
		testDeviceHashes: String(env.TEST_DEVICE_HASHES || "").split(",").map((hash) => hash.trim()).filter(Boolean),
		send: sendAlert(env),
	});
}

// Looks at the last hour's model calls and emails if OpenAI refuses them (see
// model-call-alert.mjs). Answers what it found, in counts.
async function checkModelCallsNow(env) {
	return await checkModelCalls({
		dataset: env.ANALYTICS_DATASET || "onhand_events",
		query: (sql) => queryUsage(env, sql),
		kv: env.FREE_TIER_KV,
		timeZone: env.DASHBOARD_TIME_ZONE || "UTC",
		send: sendAlert(env),
	});
}

export default {
	async scheduled(event, env, ctx) {
		if (event.cron !== HOURLY_CHECKS_CRON) return ctx.waitUntil(sendDigest(env));
		// Apart, so that one failing does not stop the other.
		ctx.waitUntil(checkSignUpsNow(env).catch((error) => { console.error("sign_up_check_failed", String(error?.message || error).slice(0, 200)); }));
		ctx.waitUntil(checkModelCallsNow(env).catch((error) => { console.error("model_call_check_failed", String(error?.message || error).slice(0, 200)); }));
	},
	// Sends a digest now, for testing: POST with the trigger secret. The same
	// to /check-sign-ups or /check-model-calls runs that hourly check now.
	// Anything else is the usage dashboard on its own host, or nothing at all.
	async fetch(request, env) {
		const authorized = request.method === "POST" && env.DIGEST_TRIGGER_SECRET && request.headers.get("Authorization") === `Bearer ${env.DIGEST_TRIGGER_SECRET}`;
		if (!authorized) return (await handleDashboardRequest(request, env)) || new Response("Not found", { status: 404 });
		try {
			const { pathname } = new URL(request.url);
			if (pathname === "/check-sign-ups") return Response.json({ ok: true, ...(await checkSignUpsNow(env)) });
			if (pathname === "/check-model-calls") return Response.json({ ok: true, ...(await checkModelCallsNow(env)) });
			return Response.json({ ok: true, subject: await sendDigest(env) });
		} catch (error) {
			return Response.json({ ok: false, error: String(error?.message || error) }, { status: 500 });
		}
	},
};
