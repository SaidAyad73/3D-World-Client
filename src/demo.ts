/**
 * Built-in sample scene generator used as the initial playable environment.
 */
import type { Scene } from "./types";
/**
 * Builds the open practice platform sample scene with a parcel, sofa, cushions, table, and book.
 * @returns Scene bundle containing the manifest and an empty asset map (all props use primitive boxes).
 */
export function sampleScene() {
  const scene: Scene = {
    version: 2,
    units: "relative",
    spawn: [0, 0, 2],
    objects: [],
  };
  function box(
    id: string,
    x: number,
    y: number,
    z: number,
    w: number,
    h: number,
    d: number,
    color: string,
    movable = false,
  ) {
    scene.objects.push({
      id,
      label: id,
      color,
      position: [x, y, z],
      size: [w, h, d],
      rotation: [0, 0, 0, 1],
      physics: {
        rigid_body: movable
          ? { body_type: "dynamic", mass_kg: 1 }
          : { body_type: "fixed" },
        contact: { friction: 0.65, restitution: 0.17 },
      },
    });
  }
  box("shell-floor", 0, -0.035, 0, 10, 0.07, 10, "#ba9c7f");
  box("rug", 0, 0.012, 0, 5, 0.024, 4, "#ded1b7");
  box("sofa", 0, 0.32, -2.4, 3.6, 0.64, 1.3, "#375e54");
  box("back", 0, 0.85, -2.91, 3.6, 0.8, 0.3, "#365c4f");
  for (const side of [-1, 1]) {
    box("arm" + side, side * 1.65, 0.8, -2.4, 0.3, 0.52, 1.3, "#375e54");
    box("cushion" + side, side, 0.82, -2.3, 0.78, 0.36, 0.72, "#c58a46", true);
  }
  box("table", 0, 0.38, 0, 2, 0.7, 1, "#6d4333");
  box("parcel", 0.56, 1.08, 0.18, 0.62, 0.68, 0.62, "#ec7340", true);
  box("book", -0.65, 0.8, 0, 0.46, 0.12, 0.58, "#486175", true);
  return { scene, files: {} };
}
