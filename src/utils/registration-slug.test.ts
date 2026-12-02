import { describe, expect, it } from "vitest";
import { registrationSlug } from "./registration-slug";
import { isValidBusinessSlug } from "./business-slug";

describe("registrationSlug", () => {
  it("uses an English business name as is on the first attempt", () => {
    expect(registrationSlug("Roni's Kitchen", 0)).toBe("ronis-kitchen");
  });

  it("adds a suffix on a retry (slug collision)", () => {
    expect(registrationSlug("Roni's Kitchen", 1, () => "ab12cd")).toBe("ronis-kitchen-ab12cd");
  });

  it("a Hebrew name gets business-<suffix>, never a Hebrew slug", () => {
    expect(registrationSlug("הסטודיו של נועה", 0, () => "x9y8z7")).toBe("business-x9y8z7");
  });

  it("always produces a slug the trial accepts (clean English)", () => {
    for (const name of ["הסטודיו של נועה", "Roni's Kitchen", "  ", "קפה Joe", "!!!"]) {
      for (const attempt of [0, 1, 2, 3]) expect(isValidBusinessSlug(registrationSlug(name, attempt))).toBe(true);
    }
  });
});
