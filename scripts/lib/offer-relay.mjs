// Deduplicate submissions to the offers topic and bound the gateway's paid publishing attempts.
import fs from "node:fs";
import path from "node:path";

export class RelayLimitError extends Error {}

/**
 * @param {{ findPublished: (hash: string) => Promise<number | null>, limit?: number, publishLimit?: number,
 *   stateFile?: string, windowMs?: number, now?: () => number }} o
 *   findPublished: the topic sequence number of an offer with this proposal hash already on the topic, or null.
 */
export function relayGuard({ findPublished, limit = 10, publishLimit = 30, stateFile, windowMs = 60 * 60_000, now = Date.now }) {
	for (const value of [limit, publishLimit]) {
		if (!Number.isSafeInteger(value) || value < 1) throw new RangeError("offer relay limits must be positive integers");
	}
	const relayed = new Map(); // proposal hash -> result promise and cache expiry
	const hits = new Map(); // client -> timestamps of its relays in the current window
	let nextPrune = 0;
	let attempts = [];

	// Reserve before HCS is called. A failed submission may still have incurred a fee.
	function reservePublish() {
		const t = now();
		if (stateFile) {
			try {
				attempts = JSON.parse(fs.readFileSync(stateFile, "utf8"));
				if (!Array.isArray(attempts) || !attempts.every(Number.isSafeInteger)) {
					throw new Error("invalid offer relay state");
				}
			} catch (e) {
				if (e.code !== "ENOENT") throw e;
			}
		}
		attempts = attempts.filter((at) => t - at < windowMs);
		if (attempts.length >= publishLimit) throw new RelayLimitError("gateway publish limit reached; try again within the hour");
		attempts.push(t);
		if (stateFile) {
			fs.mkdirSync(path.dirname(stateFile), { recursive: true });
			const tempFile = stateFile + ".tmp";
			fs.writeFileSync(tempFile, JSON.stringify(attempts), { mode: 0o600 });
			fs.renameSync(tempFile, stateFile);
		}
	}

	/** False when this client has used up its relays for the window; counts the attempt otherwise. */
	function allow(client) {
		const t = now();
		if (t >= nextPrune) {
			for (const [address, times] of hits) {
				if (t - times.at(-1) >= windowMs) hits.delete(address);
			}
			for (const [hash, entry] of relayed) {
				if (entry.expiresAt <= t) relayed.delete(hash);
			}
			nextPrune = t + windowMs;
		}
		const recent = (hits.get(client) ?? []).filter((x) => t - x < windowMs);
		if (recent.length >= limit) {
			hits.set(client, recent);
			return false;
		}
		recent.push(t);
		hits.set(client, recent);
		return true;
	}

	/**
	 * Publish once per hash. Concurrent calls for the same hash share one publish; a hash already on the topic is
	 * not published again. Returns { seq, duplicate }.
	 * @param {string} hash
	 * @param {() => Promise<number>} publish
	 */
	async function once(hash, publish) {
		const key = String(hash).toLowerCase();
		const known = relayed.get(key);
		if (known) return { seq: (await known.result).seq, duplicate: true };
		const entry = {
			expiresAt: Infinity,
			result: (async () => {
				const seq = await findPublished(key);
				if (seq != null) return { seq, duplicate: true };
				reservePublish();
				return { seq: await publish(), duplicate: false };
			})()
		};
		relayed.set(key, entry);
		try {
			const result = await entry.result;
			entry.expiresAt = now() + windowMs;
			return result;
		} catch (e) {
			relayed.delete(key); // a failed publish may be retried
			throw e;
		}
	}

	return { allow, once };
}
