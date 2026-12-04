import fs from "node:fs";
import path from "node:path";

export function loadCheckpoint(file) {
  try {
    const raw = JSON.parse(fs.readFileSync(file, "utf8"));
    return {
      repliedRequests: new Set(raw.repliedRequests ?? []),
      loans: raw.loans ?? {},
      lastLedgerSeq: raw.lastLedgerSeq ?? 0,
    };
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    return { repliedRequests: new Set(), loans: {}, lastLedgerSeq: 0 };
  }
}

export function saveCheckpoint(file, state) {
  fs.mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
  const raw = {
    ...state,
    repliedRequests: [...state.repliedRequests].sort((a, b) => a - b),
  };
  const temporary = file + "." + process.pid + ".tmp";
  fs.writeFileSync(temporary, JSON.stringify(raw, null, 2) + "\n");
  fs.renameSync(temporary, file);
}

export function appendJsonl(file, record) {
  fs.mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
  fs.appendFileSync(file, JSON.stringify(record) + "\n");
}

export const eip191Payload = (entry) => JSON.stringify({
  v: entry.v,
  type: entry.type,
  at: entry.at,
  event: entry.event,
});
