import { describe, expect, it } from "vitest";
import { collectBusinessImageUrls } from "./business-media-url";

const base = { coverImage: { url: "https://x/cover.jpg" }, gallery: [], testimonials: [] };

describe("collectBusinessImageUrls: תמונת בעלת העסק", () => {
  it("כוללת את תמונת הבעלים כשיש", () => {
    expect(collectBusinessImageUrls({ ...base, ownerPhoto: { url: "https://x/owner.jpg" } })).toEqual(["https://x/cover.jpg", "https://x/owner.jpg"]);
  });

  it("מתעלמת ממנה כשאין תמונה (null או חסר)", () => {
    expect(collectBusinessImageUrls({ ...base, ownerPhoto: null })).toEqual(["https://x/cover.jpg"]);
    expect(collectBusinessImageUrls(base)).toEqual(["https://x/cover.jpg"]);
  });
});
