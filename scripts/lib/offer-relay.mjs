// Guards for POST /v1/offers, the free relay that pays the HCS fee to publish a lender's offer.
//
// Free and unauthenticated means two ways to drain the publisher account: post the same valid offer again and again,
// or post many offers fast. So the relay publishes each proposal hash at most once (a repeat gets the first sequence
// number back, which also makes a browser retry harmless) and caps relays per client per window.

/**
 * @param {{ findPublished: (hash: string) => Promise<number | null>, limit?: number, windowMs?: number, now?: () => number }} o
 *   findPublished: the topic sequence number of an offer with this proposal hash already on the topic, or null.
 */
export function relayGuard({ findPublished, limit = 10, windowMs = 60 * 60_000, now = Date.now }) {
	const relayed = new Map(); // proposalHash (lowercase) -> seq, or a Promise<seq> while it is being published
	const hits = new Map(); // client -> timestamps of its relays in the current window

	/** False when this client has used up its relays for the window; counts the attempt otherwise. */
	function allow(client) {
		const t = now();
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
		if (relayed.has(key)) return { seq: await relayed.get(key), duplicate: true };
		let existed = false;
		const pending = (async () => {
			const seq = await findPublished(key);
			if (seq != null) return (existed = true), seq;
			return publish();
		})();
		relayed.set(key, pending);
		try {
			const seq = await pending;
			relayed.set(key, seq);
			return { seq, duplicate: existed };
		} catch (e) {
			relayed.delete(key); // a failed publish may be retried
			throw e;
		}
	}

	return { allow, once };
}
