import { expect, test } from "vitest";

import { checkName } from "./naming.js";

const names = new Map([
  ["Hero A", "Warm"],
  ["Hero B", "Hero B"],
]);

test("checkName takes a fresh name, trimmed and with its whitespace collapsed", () => {
  expect(checkName("Cool", "Hero A", names)).toEqual({ kind: "set", value: "Cool" });
  expect(checkName("  Cool   morning ", "Hero A", names)).toEqual({
    kind: "set",
    value: "Cool morning",
  });
  expect(checkName("Hero A", "Hero B", names)).toEqual({ kind: "set", value: "Hero A" });
});

test("checkName puts the config's title back, or changes nothing", () => {
  expect(checkName("   ", "Hero A", names)).toEqual({ kind: "reset", value: "Hero A" });
  expect(checkName("Hero A", "Hero A", names)).toEqual({ kind: "reset", value: "Hero A" });
  expect(checkName("", "Hero B", names)).toEqual({ kind: "same" });
  expect(checkName("Warm", "Hero A", names)).toEqual({ kind: "same" });
});

test("checkName refuses a name another direction already shows, as it reads on screen", () => {
  expect(checkName("Hero B", "Hero A", names)).toEqual({ kind: "taken", by: "Hero B" });
  expect(checkName("  hero   b  ", "Hero A", names)).toEqual({ kind: "taken", by: "Hero B" });
  expect(checkName("Warm", "Hero B", names)).toEqual({ kind: "taken", by: "Warm" });
});
