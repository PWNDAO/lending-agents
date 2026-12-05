export const short = (a: string): string => (a.length > 10 ? `${a.slice(0, 6)}…${a.slice(-4)}` : a);

export const localDate = (ts: number): string => new Date(ts * 1000).toLocaleString();

export const localIso = (iso: string): string => new Date(iso).toLocaleString();

// "Dec 8, 3:04 PM": due dates, where the hour matters.
export const when = (d: Date): string =>
	d.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });

// "Dec 8": offer expiry and closed loans.
export const day = (d: Date): string => d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });

const DAY = 86_400_000;
export function timeLeft(ms: number): string {
	if (ms <= 0) return 'Past due';
	const d = Math.floor(ms / DAY);
	const h = Math.floor((ms % DAY) / 3_600_000);
	return d ? `${d}d ${h}h` : `${h}h ${Math.floor((ms % 3_600_000) / 60_000)}m`;
}

// Thousands separators on a decimal string, cut (never rounded) to `maxFraction` digits, trailing zeros dropped.
// Works on the string from formatUnits, so no precision is lost to floats.
export function grouped(decimal: string, maxFraction = 18): string {
	const [int, frac = ''] = decimal.split('.');
	const head = int.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
	const tail = frac.slice(0, maxFraction).replace(/0+$/, '');
	return tail ? `${head}.${tail}` : head;
}
