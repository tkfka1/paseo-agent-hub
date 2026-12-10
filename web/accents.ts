/** hkaiservice accent themes (docs/theming.md), in the order its settings example shows them. */
export const ACCENTS = [
  ["classic", "클래식 블루"],
  ["sage", "세이지"],
  ["magenta", "마젠타"],
  ["peri", "페리"],
  ["mocha", "모카"],
  ["graphite", "그래파이트"],
] as const;
export type Accent = (typeof ACCENTS)[number][0];
