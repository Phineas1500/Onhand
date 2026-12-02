// The store listing in each language. The name and the one-line summary are the
// extension's _locales/<locale>/messages.json, which the manifest points at; the
// long description is docs/store-listing/<locale>.txt (docs/STORE_LISTING.md for
// English) and is pasted into each store's dashboard.
//
// The Chrome Web Store rejects a package whose name or summary is too long in any
// language, and Edge won't publish an update until every language in the package
// has a description, so preflight and packaging check all of it first.
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";

export const DEFAULT_LOCALE = "en";
const NAME_KEY = "extName";
const SUMMARY_KEY = "extDescription";
const NAME_LIMIT = 75;
const SUMMARY_LIMIT = 132;
// Edge's limits for a description. Chrome's are wider.
const DESCRIPTION_MIN = 250;
const DESCRIPTION_MAX = 10000;
// The locales the Chrome Web Store lists. Chrome ignores a folder with any other
// name. The store doesn't fall back from a regional locale to its language: a
// visitor browsing in es_419 or pt_PT sees English unless that folder exists.
const STORE_LOCALES = new Set(
	"ar am bg bn ca cs da de el en en_AU en_GB en_US es es_419 et fa fi fil fr gu he hi hr hu id it ja kn ko lt lv ml mr ms nl no pl pt_BR pt_PT ro ru sk sl sr sv sw ta te th tr uk vi zh_CN zh_TW".split(" "),
);

const EXTENSION_DIR = "packages/browser-extension";
const characters = (text) => [...text].length;

/** Each locale's store name and summary, keyed by locale folder name. */
export async function readStoreLocales(root) {
	const localesDir = join(root, EXTENSION_DIR, "_locales");
	const folders = (await readdir(localesDir, { withFileTypes: true })).filter((entry) => entry.isDirectory()).map((entry) => entry.name);
	const locales = {};
	for (const locale of folders.sort()) {
		const messages = JSON.parse(await readFile(join(localesDir, locale, "messages.json"), "utf8"));
		locales[locale] = { name: String(messages[NAME_KEY]?.message ?? ""), summary: String(messages[SUMMARY_KEY]?.message ?? "") };
	}
	return locales;
}

/** Returns the locales found and a list of problems (empty when the listing is ready to ship). */
export async function checkStoreLocales(root) {
	const problems = [];
	const manifest = JSON.parse(await readFile(join(root, EXTENSION_DIR, "manifest.json"), "utf8"));
	if (manifest.name !== `__MSG_${NAME_KEY}__`) problems.push(`manifest name must be __MSG_${NAME_KEY}__`);
	if (manifest.description !== `__MSG_${SUMMARY_KEY}__`) problems.push(`manifest description must be __MSG_${SUMMARY_KEY}__`);
	if (manifest.default_locale !== DEFAULT_LOCALE) problems.push(`manifest default_locale must be "${DEFAULT_LOCALE}"`);

	let locales;
	try {
		locales = await readStoreLocales(root);
	} catch (error) {
		return { locales: [], problems: [...problems, `_locales could not be read: ${error?.message || error}`] };
	}
	if (!locales[DEFAULT_LOCALE]) problems.push(`_locales/${DEFAULT_LOCALE}/messages.json is missing`);

	const englishListing = await readFile(join(root, "docs/STORE_LISTING.md"), "utf8");
	for (const [locale, { name, summary }] of Object.entries(locales)) {
		if (!STORE_LOCALES.has(locale)) problems.push(`${locale}: not a locale the Chrome Web Store lists`);
		if (!name.startsWith("Onhand")) problems.push(`${locale}: the name must start with "Onhand"`);
		if (characters(name) > NAME_LIMIT) problems.push(`${locale}: the name is ${characters(name)} characters (limit ${NAME_LIMIT})`);
		if (!summary) problems.push(`${locale}: the summary is missing`);
		if (characters(summary) > SUMMARY_LIMIT) problems.push(`${locale}: the summary is ${characters(summary)} characters (limit ${SUMMARY_LIMIT})`);
		if (locale === DEFAULT_LOCALE) {
			if (!englishListing.includes(`\n${name}\n`) || !englishListing.includes(`\n${summary}\n`)) {
				problems.push("en: docs/STORE_LISTING.md doesn't show the same name and summary as _locales/en/messages.json");
			}
			continue;
		}
		const descriptionPath = `docs/store-listing/${locale}.txt`;
		let description = "";
		try {
			description = (await readFile(join(root, descriptionPath), "utf8")).trim();
		} catch {}
		if (!description) problems.push(`${locale}: ${descriptionPath} is missing, and the stores need a description for every language in the package`);
		else if (characters(description) < DESCRIPTION_MIN || characters(description) > DESCRIPTION_MAX) {
			problems.push(`${locale}: ${descriptionPath} is ${characters(description)} characters (Edge takes ${DESCRIPTION_MIN} to ${DESCRIPTION_MAX})`);
		}
	}
	return { locales: Object.keys(locales), problems };
}
