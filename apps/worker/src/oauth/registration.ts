// The dynamic client registration cap (Task 3.9). `POST /register` is open and unauthenticated, and each
// registration is a KV write: about 1,000 anonymous registrations would spend the Free plan's daily KV writes and
// lock every agent out of token issue and refresh until UTC midnight. So a registration first needs a slot:
//
// - a best-effort limit per isolate of `REGISTRATIONS_PER_IP_HOUR` from one client IP (`CF-Connecting-IP`),
//   checked first because it costs nothing;
// - the deployment-wide daily counter in the quota object (`DCR_PER_DAY`, 50 by default, a deployer var that
//   may lower it; clamped at `DCR_PER_DAY_MAX`). 1 Durable Object request and 1 row written per registration.
//
// A refusal is 403 `access_denied`, answered before the library stores anything, so it writes nothing to KV.
// No Workers Rate Limiting binding: it is approximate, per location, and not proven on the Free plan.
import type { ClientRegistrationCallbackOptions, ClientRegistrationCallbackResult } from "@cloudflare/workers-oauth-provider";
import { env as workerEnv } from "cloudflare:workers";
import type { Env } from "../env";
import { quotaStub } from "../quota/stub";

/** Registrations a day per deployment unless `DCR_PER_DAY` lowers it. */
export const DCR_PER_DAY_DEFAULT = 50;
/** The most `DCR_PER_DAY` may set: never raise it past this without recounting the KV writes a day holds. */
export const DCR_PER_DAY_MAX = 200;
/** Registrations an hour from one IP, per isolate (best effort: another isolate keeps its own count). */
export const REGISTRATIONS_PER_IP_HOUR = 5;
/** IPs one isolate remembers; the oldest is forgotten first. */
const IP_ENTRIES_MAX = 1024;

/** The daily registration cap: `DCR_PER_DAY` when it is a whole number from 0, at most `DCR_PER_DAY_MAX`. */
export function dcrPerDay(env: Pick<Env, "DCR_PER_DAY">): number {
  const raw = env.DCR_PER_DAY?.trim();
  if (raw === undefined || !/^\d+$/.test(raw)) return DCR_PER_DAY_DEFAULT;
  return Math.min(Number(raw), DCR_PER_DAY_MAX);
}

/** Registrations per IP in the current epoch hour, for this isolate. */
const perIp = new Map<string, { hour: number; count: number }>();

/** Counts one registration from `ip` this hour, or refuses it (false) when the IP has had its share. */
function takeIpSlot(ip: string, now: number): boolean {
  const hour = Math.floor(now / 3_600_000);
  const seen = perIp.get(ip);
  const count = seen !== undefined && seen.hour === hour ? seen.count : 0;
  if (count >= REGISTRATIONS_PER_IP_HOUR) return false;
  perIp.delete(ip); // re-inserted last, so the map's order is oldest first
  if (perIp.size >= IP_ENTRIES_MAX) perIp.delete(perIp.keys().next().value!);
  perIp.set(ip, { hour, count: count + 1 });
  return true;
}

const refused = (description: string): ClientRegistrationCallbackResult => ({ code: "access_denied", description, status: 403 });

/**
 * The provider's `clientRegistrationCallback`: nothing allows, an object refuses. The library passes it no `env`
 * (one provider serves every request of its origin), so it reads the Worker's bindings from `cloudflare:workers`.
 */
export async function registrationCallback({ request }: ClientRegistrationCallbackOptions): Promise<ClientRegistrationCallbackResult | void> {
  const ip = request.headers.get("cf-connecting-ip") ?? "unknown";
  if (!takeIpSlot(ip, Date.now())) return refused("Too many client registrations from this address. Try again later.");
  const env = workerEnv as unknown as Env;
  let ok: boolean;
  try {
    ok = await quotaStub(env).registerClient(dcrPerDay(env));
  } catch (e) {
    console.error("filigree: the registration cap could not be checked", e);
    return { code: "temporarily_unavailable", description: "Client registration is unavailable. Try again later.", status: 503 };
  }
  if (!ok) return refused("This Filigree has reached its client registrations for today. Try again tomorrow.");
}
