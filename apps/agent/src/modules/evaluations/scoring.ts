export type Check = "contains" | "not_contains" | "equals" | "none";

/** Text checks only, ignoring case and outer whitespace: the same answer always scores the same. */
export function score(check: Check, expected: string, output: string): "passed" | "failed" | "completed" {
  if (check === "none") return "completed";
  const actual = output.trim().toLowerCase();
  const wanted = expected.trim().toLowerCase();
  const passed = check === "equals" ? actual === wanted : actual.includes(wanted) === (check === "contains");
  return passed ? "passed" : "failed";
}
