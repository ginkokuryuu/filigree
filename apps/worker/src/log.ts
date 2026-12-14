// Log lines about one sync transaction (Task 2.9).

/**
 * The first argument of every log line about sync transaction `txId`: `filigree: <what> (tx <id>)`. The
 * workspace object (hub.ts, object.ts) and the Worker's routes that submit a transaction (members.ts,
 * attachments.ts) all write it. The id is in the message text itself, so scripts/trace-tx.ts finds the line
 * in Workers Logs by it, whatever the other arguments are.
 */
export const txLog = (what: string, txId: string): string => `filigree: ${what} (tx ${txId})`;
