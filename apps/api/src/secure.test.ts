import { describe, it, expect, vi } from "vitest";
describe("Slack token encryption", () => {
  it("round trips randomized ciphertext and rejects tampering", async () => {
    vi.stubEnv("DATABASE_URL", "postgresql://test:test@localhost:5432/test");
    vi.stubEnv("SESSION_SECRET", "0123456789abcdef0123456789abcdef");
    vi.stubEnv(
      "TOKEN_ENCRYPTION_KEY",
      "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
    );
    const { seal, unseal } = await import("./secure.js");
    const a = seal("secret-token"),
      b = seal("secret-token");
    expect(unseal(a)).toBe("secret-token");
    expect(a).not.toBe(b);
    expect(a).not.toContain("secret-token");
    const tampered = a.slice(0, -1) + (a.endsWith("0") ? "1" : "0");
    expect(() => unseal(tampered)).toThrow();
    vi.unstubAllEnvs();
  });
});
