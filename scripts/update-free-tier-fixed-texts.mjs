// Adds this version's instructions and tools to the Onhand Free Worker's file
// of texts it knows by id. Part of a release: docs/RELEASING.md.
import { fileURLToPath } from "node:url";
import { readFile } from "node:fs/promises";
import { addFixedTexts, FIXED_TEXTS_FILE } from "./lib/free-tier-fixed-texts.mjs";

const { version } = JSON.parse(await readFile(new URL("../packages/browser-extension/manifest.json", import.meta.url), "utf8"));
const { added, texts, releases } = await addFixedTexts(version);
console.log(`${fileURLToPath(FIXED_TEXTS_FILE)}: ${added} new texts for ${version}, ${texts} in all, versions ${releases.join(", ")}`);
