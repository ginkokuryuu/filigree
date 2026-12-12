// Shared worker-test helpers. A plain module of exported helpers; later tasks add theirs here.
import { env } from "cloudflare:workers";
import { createDevSession } from "../src/auth/session";

/** A verified user `userId` (created if missing) with a fresh session. `cookie` is the `Cookie` header value. */
export async function signIn(userId: string): Promise<{ cookie: string }> {
  const { token } = await createDevSession(env.DB, userId);
  return { cookie: `__Host-filigree_session=${token}` };
}
