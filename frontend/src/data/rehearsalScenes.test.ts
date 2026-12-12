import { expect, it } from "vitest";
import { rehearsalScene } from "./rehearsalScenes";

it("loads a single, responsive illustration for each scene and custom theme", () => {
  const themes = ["airport", "hotel", "presentation", "ferry", "custom"];
  const art = themes.map(key => rehearsalScene(key).image);
  expect(new Set(art).size).toBe(themes.length);
  for (const key of themes) {
    const scene = rehearsalScene(key);
    expect(scene.image).toContain(`/${key}.webp`);
    expect(scene.small).toContain(`/${key}-small.webp`);
  }
});
