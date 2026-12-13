// ESLint fixture for decision 0004 rule 3 (eslint.config.js): every line below must be flagged by
// `no-restricted-syntax`. Each carries a disable comment, and this file reports an unused disable as an
// error, so `pnpm lint` fails if a selector stops matching. The last lines must not be flagged.
declare const ns: Record<string, (name?: string) => unknown>;

// eslint-disable-next-line no-restricted-syntax -- dotted getByName
export const a = ns.getByName("w");
// eslint-disable-next-line no-restricted-syntax -- dotted idFromName
export const b = ns.idFromName("w");
// eslint-disable-next-line no-restricted-syntax -- dotted idFromString
export const c = ns.idFromString("w");
// eslint-disable-next-line no-restricted-syntax -- dotted newUniqueId
export const d = ns.newUniqueId();
// eslint-disable-next-line no-restricted-syntax -- computed getByName
export const e = ns["getByName"]("w");
// eslint-disable-next-line no-restricted-syntax -- computed newUniqueId
export const f = ns["newUniqueId"]();
// eslint-disable-next-line no-restricted-syntax -- destructured
export const { idFromString } = ns;
// eslint-disable-next-line no-restricted-syntax -- destructured with a string key
export const { "getByName": g } = ns;

// Not stubs: an object literal with the same key, and another method.
export const literal = { getByName: 1 };
export const other = ns.get?.("w");
