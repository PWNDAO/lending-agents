export const short = (a: string): string => (a.length > 10 ? `${a.slice(0, 6)}…${a.slice(-4)}` : a);

export const localDate = (ts: number): string => new Date(ts * 1000).toLocaleString();

export const localIso = (iso: string): string => new Date(iso).toLocaleString();
