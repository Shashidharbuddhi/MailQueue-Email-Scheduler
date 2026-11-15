import { describe, it, expect } from "vitest";
import { parseRecipients } from "./recipients";
describe("recipient import parsing", () => {
  it("accepts CSV/text separators, trims quotes, and removes duplicates", () => {
    expect(
      parseRecipients(
        '"ada@example.com", bad; lin@example.org\nada@example.com',
      ),
    ).toEqual({ valid: ["ada@example.com", "lin@example.org"], invalid: 1 });
  });
  it("returns no accepted addresses for invalid rows", () => {
    expect(parseRecipients("missing-at-sign\n@invalid.test")).toEqual({
      valid: [],
      invalid: 2,
    });
  });
});
