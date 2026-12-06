// The deployed gateway URL, read from deployments/site.json.
// One artifact, so a new domain is one edit here plus `node scripts/site-url.mjs --write` for the text copies.
import fs from "fs";

export const SITE = JSON.parse(fs.readFileSync(new URL("../../deployments/site.json", import.meta.url)));
export const GATEWAY = SITE.gateway.replace(/\/$/, "");
