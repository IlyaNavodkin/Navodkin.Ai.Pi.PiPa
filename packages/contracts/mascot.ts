// A user's default appearance depends on the contents and order of these lists.
// Add choices to the catalog below without changing the published defaults.
export const ASSISTANT_APPEARANCE_V1 = {
  shape: ["round", "triangle", "cloud", "star", "pixel", "pillow", "petal", "drop", "bean", "kite"],
  color: ["orange", "blue", "violet", "green", "yellow", "pink", "mint", "cyan"],
  eyes: ["pill", "dot", "arc", "spark", "square"],
  mouth: ["smile", "laugh", "grin", "dot", "wave"],
} as const;

export const ASSISTANT_SHAPES = [...ASSISTANT_APPEARANCE_V1.shape, "wave"] as const;
export const ASSISTANT_COLORS = [...ASSISTANT_APPEARANCE_V1.color, "indigo"] as const;
export const ASSISTANT_EYES = [...ASSISTANT_APPEARANCE_V1.eyes, "pupil"] as const;
export const ASSISTANT_MOUTHS = [...ASSISTANT_APPEARANCE_V1.mouth, "line"] as const;

export type AssistantAppearance = {
  shape: (typeof ASSISTANT_SHAPES)[number];
  color: (typeof ASSISTANT_COLORS)[number];
  eyes: (typeof ASSISTANT_EYES)[number];
  mouth: (typeof ASSISTANT_MOUTHS)[number];
};


export function isAppearance(value: unknown): value is AssistantAppearance {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const keys = Object.keys(value)
  const traits=value as Record<string,unknown>
  return keys.length===4 && ASSISTANT_SHAPES.some(x=>x===traits.shape) &&
    ASSISTANT_COLORS.some(x=>x===traits.color) && ASSISTANT_EYES.some(x=>x===traits.eyes) &&
    ASSISTANT_MOUTHS.some(x=>x===traits.mouth)
}
