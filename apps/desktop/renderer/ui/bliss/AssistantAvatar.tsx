import { useId, useRef } from "react";

import type { AssistantAppearance } from "./types";
import {
  ASSISTANT_AVATAR_EYES,
  ASSISTANT_AVATAR_MOUTHS,
  ASSISTANT_AVATAR_PALETTE,
  ASSISTANT_AVATAR_SHAPES,
} from "./assistant-avatar-art";
import styles from "./AssistantAvatar.module.css";
import {
  type AssistantAvatarPhase,
  type AssistantReactionRequest,
  useAssistantAvatarMotion,
} from "./useAssistantAvatarMotion";

type Props = {
  appearance: AssistantAppearance;
  awake: boolean;
  active?: boolean;
  phase?: AssistantAvatarPhase;
  reaction?: AssistantReactionRequest;
};

const INK = "#271a3c";
const GLINT = "#fffaf8";
const BLUSH = "#ff7aa6";
const TWINKLE = "M 0 -10 3 -3 10 0 3 3 0 10 -3 3 -10 0 -3 -3 Z";

function Eye({ kind }: { kind: AssistantAppearance["eyes"] }) {
  return (
    <>
      <path d={ASSISTANT_AVATAR_EYES[kind]} fill={kind === "pupil" ? GLINT : undefined} />
      {kind === "pupil" ? <ellipse rx="5" ry="7" /> : null}
      {kind === "spark" ? <path d={TWINKLE} fill={GLINT} /> : null}
    </>
  );
}

export function AssistantAvatar({
  appearance,
  awake,
  active = true,
  phase = "idle",
  reaction,
}: Props) {
  const stage = useRef<HTMLSpanElement>(null);
  const speech = useRef<SVGGElement>(null);
  const id = useId();
  const fillId = id + "-fill";
  const clipId = id + "-clip";
  useAssistantAvatarMotion(stage, speech, awake, active, phase, reaction);

  const shape = ASSISTANT_AVATAR_SHAPES[appearance.shape];
  const [light, base] = ASSISTANT_AVATAR_PALETTE[appearance.color];

  return (
    <span
      ref={stage}
      className={styles.stage}
      data-color={appearance.color}
      data-shape={appearance.shape}
      data-eyes={appearance.eyes}
      data-mouth={appearance.mouth}
      data-motion={awake ? "idle" : "sleep"}
      data-phase={phase}
      data-awake={awake}
      aria-hidden="true"
    >
      <svg className={styles.figure} viewBox="0 0 240 200" focusable="false">
        <defs>
          <linearGradient
            id={fillId}
            gradientUnits="userSpaceOnUse"
            x1="46"
            y1="22"
            x2="179"
            y2="180"
          >
            <stop stopColor={light} />
            <stop offset="1" stopColor={base} />
          </linearGradient>
          <clipPath id={clipId}>
            <path d={shape.path} />
          </clipPath>
        </defs>
        <g className={styles.gesture}>
          <g className={styles.idle}>
            <g className={styles.pose}>
              <g className={styles.speech} data-assistant-speech ref={speech}>
                <path d={shape.path} fill={`url(#${fillId})`} />
                <g clipPath={`url(#${clipId})`}>
                  <g transform={`translate(120 ${shape.faceY})`} fill={INK}>
                    <g className={styles.cheeks} fill={BLUSH}>
                      <ellipse cx="-33" cy="25" rx="8" ry="4.5" />
                      <ellipse cx="33" cy="25" rx="8" ry="4.5" />
                    </g>
                    <g className={styles.sleepFace}>
                      <path
                        d="M -40 -1 Q -29 11 -18 -1 M 18 -1 Q 29 11 40 -1"
                        fill="none"
                        stroke={INK}
                        strokeWidth="6"
                        strokeLinecap="round"
                      />
                      <ellipse className={styles.sleepMouth} cy="27" rx="5" ry="6" />
                    </g>
                    <g className={styles.gaze}>
                      <g className={styles.eyeLine}>
                        <g className={styles.eyes}>
                          <g transform="translate(-29 0)">
                            <Eye kind={appearance.eyes} />
                          </g>
                          <g transform="translate(29 0)">
                            <g className={styles.rightEye}>
                              <Eye kind={appearance.eyes} />
                            </g>
                          </g>
                        </g>
                      </g>
                      <path
                        className={styles.mouth}
                        d={ASSISTANT_AVATAR_MOUTHS[appearance.mouth]}
                        fill={appearance.mouth === "grin" ? GLINT : undefined}
                      />
                      <path
                        className={styles.thinkMouth}
                        d="M 0 25 Q 8 29 15 23"
                        fill="none"
                        stroke={INK}
                        strokeWidth="4"
                        strokeLinecap="round"
                      />
                      <ellipse className={styles.voiceMouth} cy="26" rx="11" ry="9" />
                      <ellipse className={styles.popMouth} cy="28" rx="8" ry="9" />
                    </g>
                  </g>
                </g>
              </g>
            </g>
          </g>
        </g>
        <g className={styles.sparkles} fill={light}>
          <path className={styles.sparkle} d="M 43 72 l 4 8 8 4 -8 4 -4 8 -4 -8 -8 -4 8 -4 Z" />
          <path
            className={styles.sparkle}
            fill={GLINT}
            d="M 194 41 l 3 7 7 3 -7 3 -3 7 -3 -7 -7 -3 7 -3 Z"
          />
          <path className={styles.sparkle} d="M 214 96 l 2 5 5 2 -5 2 -2 5 -2 -5 -5 -2 5 -2 Z" />
        </g>
        <path
          className={styles.sleepMark}
          d="M 190 43 h 17 l -17 17 h 17 M 212 18 h 14 l -14 14 h 14"
          fill="none"
          stroke={light}
          strokeWidth="4"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
    </span>
  );
}
