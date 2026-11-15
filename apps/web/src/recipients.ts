const emailPattern = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
export function parseRecipients(text: string) {
  const entries = text
    .split(/[\s,;]+/)
    .map((x) => x.trim().replace(/^"|"$/g, ""))
    .filter(Boolean);
  const validRows = entries.filter((x) => emailPattern.test(x));
  const valid = [...new Set(validRows)];
  return { valid, invalid: entries.length - validRows.length };
}
