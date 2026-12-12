import {
  ASSISTANT_APPEARANCE_V1,
  type AssistantAppearance,
} from "./types";

/** Stable hash for mixing an account ID and a trait. It is only used for presentation. */
function hashTrait(accountId: string, trait: keyof AssistantAppearance): number {
  const seed = `koster:assistant-appearance:v1:${trait}:${accountId}`;
  let hash = 0x811c9dc5;
  for (let index = 0; index < seed.length; index += 1) {
    hash = Math.imul(hash ^ seed.charCodeAt(index), 0x01000193);
  }
  hash = Math.imul(hash ^ (hash >>> 16), 0x85ebca6b);
  hash = Math.imul(hash ^ (hash >>> 13), 0xc2b2ae35);
  return (hash ^ (hash >>> 16)) >>> 0;
}

function pick<T>(options: readonly [T, ...T[]], hash: number): T {
  return options[hash % options.length] ?? options[0];
}

export function getAssistantAppearance(accountId: string): AssistantAppearance {
  const traits = ASSISTANT_APPEARANCE_V1;
  return {
    shape: pick(traits.shape, hashTrait(accountId, "shape")),
    color: pick(traits.color, hashTrait(accountId, "color")),
    eyes: pick(traits.eyes, hashTrait(accountId, "eyes")),
    mouth: pick(traits.mouth, hashTrait(accountId, "mouth")),
  };
}
