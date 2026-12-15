// The scripted MCP OAuth flow shared by the e2e specs that need a real agent grant (agents.spec.ts, mcp.spec.ts):
// register a client, approve it on the consent page as the signed-in person (PKCE), exchange the code.
import { createHash, randomBytes } from "node:crypto";
import type { APIRequestContext, Page } from "@playwright/test";
import { BASE_URL, expect } from "./fixtures";

// The Worker allows 5 registrations an hour from one IP (per isolate, oauth/registration.ts): each one here claims its own
// address, as a real agent on its own machine would, so the number of specs that register is not capped by it.
let nextAddress = 0;
const freshAddress = () => `2001:db8::${(Date.now() % 0xffff).toString(16)}:${(++nextAddress).toString(16)}`;

const CALLBACK = "http://127.0.0.1:33418/callback";

/** Registers a client, approves it through the consent page for `workspaceId` in `page`'s signed-in session, and returns its access token. */
export async function connectAgent(page: Page, workspaceId: string, request: APIRequestContext, clientName: string): Promise<string> {
  const reg = await request.post(`${BASE_URL}/register`, {
    headers: { "cf-connecting-ip": freshAddress() },
    data: { redirect_uris: [CALLBACK], client_name: clientName, token_endpoint_auth_method: "none", grant_types: ["authorization_code", "refresh_token"] },
  });
  expect(reg.status()).toBe(201);
  const { client_id } = (await reg.json()) as { client_id: string };
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const q = new URLSearchParams({
    response_type: "code",
    client_id,
    redirect_uri: CALLBACK,
    scope: "read write delete",
    state: "agents-e2e",
    code_challenge: challenge,
    code_challenge_method: "S256",
  });

  let code: string | null = null;
  // The agent's loopback callback, answered here: nothing listens on that port.
  await page.route((url) => url.href.startsWith(`${CALLBACK}?`), (route) => {
    code = new URL(route.request().url()).searchParams.get("code");
    return route.fulfill({ status: 200, contentType: "text/plain", body: "ok" });
  });
  await page.goto(`/authorize?${q}`);
  await page.getByLabel("Workspace").selectOption(workspaceId);
  await page.getByRole("button", { name: "Approve" }).click();
  await expect.poll(() => code).toBeTruthy();

  const exchanged = await request.post(`${BASE_URL}/token`, {
    form: { grant_type: "authorization_code", code: code!, redirect_uri: CALLBACK, client_id, code_verifier: verifier },
  });
  expect(exchanged.status()).toBe(200);
  return ((await exchanged.json()) as { access_token: string }).access_token;
}
