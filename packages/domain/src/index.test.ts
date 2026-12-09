import { describe, expect, it } from "vitest";
import { DOMAIN_VERSION } from "./index";

describe("domain", () => {
  it("exports the domain version", () => {
    expect(DOMAIN_VERSION).toBe(1);
  });
});
