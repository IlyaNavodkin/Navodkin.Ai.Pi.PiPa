import { type RefObject, useEffect, useRef } from "react";

export const ASSISTANT_REACTIONS = ["pop", "squash", "twirl", "sway", "jitter", "wink"] as const;
const REACTION_DURATION = 720;

export type AssistantAvatarPhase = "idle" | "thinking" | "answering";
export type AssistantReaction = (typeof ASSISTANT_REACTIONS)[number];
export type AssistantReactionRequest = { kind: AssistantReaction };

export function useAssistantAvatarMotion(
  stage: RefObject<HTMLSpanElement | null>,
  speech: RefObject<SVGGElement | null>,
  awake: boolean,
  active: boolean,
  phase: AssistantAvatarPhase,
  reaction?: AssistantReactionRequest,
) {
  const play = useRef<(kind: AssistantReaction, manual: boolean) => void>(null);

  useEffect(() => {
    const element = stage.current;
    if (!element) return;
    if (!active) {
      element.dataset.motionPaused = "true";
      element.dataset.motion = awake ? "idle" : "sleep";
      return;
    }

    const reduceMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
    const finePointer = window.matchMedia("(any-pointer: fine)");
    let visible = true;
    let frame = 0;
    let startTimer = 0;
    let finishTimer = 0;
    let pointerX = 0;
    let pointerY = 0;
    let lastReaction: AssistantReaction | undefined;

    function canAnimate() {
      return active && visible && !document.hidden && !reduceMotion.matches;
    }

    function resetGaze() {
      window.cancelAnimationFrame(frame);
      frame = 0;
      element?.style.removeProperty("--gaze-x");
      element?.style.removeProperty("--gaze-y");
    }

    function updateGaze() {
      frame = 0;
      if (!element) return;
      const bounds = element.getBoundingClientRect();
      const x = (pointerX - bounds.left - bounds.width / 2) / 175;
      const y = (pointerY - bounds.top - bounds.height / 2) / 127;
      const magnitude = Math.max(1, Math.hypot(x, y));
      // The face is drawn in a 240×200 SVG view box. These offsets are small on screen.
      element.style.setProperty("--gaze-x", `${((x / magnitude) * 14).toFixed(2)}px`);
      element.style.setProperty("--gaze-y", `${((y / magnitude) * 10).toFixed(2)}px`);
    }

    function follow(event: PointerEvent) {
      if (!awake || !canAnimate() || !finePointer.matches || event.pointerType === "touch") return;
      pointerX = event.clientX;
      pointerY = event.clientY;
      if (!frame) frame = window.requestAnimationFrame(updateGaze);
    }

    function rest() {
      if (!element) return;
      element.dataset.motion = awake ? "idle" : "sleep";
      delete element.dataset.reaction;
    }

    function scheduleReaction(delay: number) {
      if (!awake || phase !== "idle" || !canAnimate()) return;
      startTimer = window.setTimeout(() => {
        const options = ASSISTANT_REACTIONS.filter((kind) => kind !== lastReaction);
        const kind = options[Math.floor(Math.random() * options.length)];
        if (kind) react(kind, false);
      }, delay);
    }

    function react(kind: AssistantReaction, manual: boolean) {
      if (!element || !active || !visible || document.hidden || phase !== "idle") return;
      if (!manual && !canAnimate()) return;
      window.clearTimeout(startTimer);
      window.clearTimeout(finishTimer);
      const repeated = element.dataset.reaction === kind;
      element.dataset.motion = "reacting";
      element.dataset.reaction = kind;
      if (repeated) {
        // Restart the current CSS gesture when the preview button is pressed twice.
        for (const animation of element.getAnimations({ subtree: true })) {
          if (animation.effect?.getTiming().iterations === 1) {
            animation.currentTime = 0;
          }
        }
      }
      lastReaction = kind;
      finishTimer = window.setTimeout(() => {
        rest();
        scheduleReaction(6_200 + Math.random() * 4_100);
      }, REACTION_DURATION);
    }

    function updateAvailability() {
      if (!element) return;
      window.clearTimeout(startTimer);
      window.clearTimeout(finishTimer);
      rest();
      const enabled = canAnimate();
      element.dataset.motionPaused = String(!enabled);
      if (!enabled) resetGaze();
      if (enabled) scheduleReaction(2_700 + Math.random() * 1_100);
    }

    const observer = new IntersectionObserver(([entry]) => {
      if (!entry || visible === entry.isIntersecting) return;
      visible = entry.isIntersecting;
      updateAvailability();
    });
    observer.observe(element);
    updateAvailability();
    play.current = react;

    document.addEventListener("visibilitychange", updateAvailability);
    reduceMotion.addEventListener("change", updateAvailability);
    if (awake && active) {
      window.addEventListener("pointermove", follow, { passive: true });
      window.addEventListener("blur", resetGaze);
      document.documentElement.addEventListener("pointerleave", resetGaze);
      finePointer.addEventListener("change", resetGaze);
    }
    return () => {
      play.current = null;
      observer.disconnect();
      window.clearTimeout(startTimer);
      window.clearTimeout(finishTimer);
      resetGaze();
      document.removeEventListener("visibilitychange", updateAvailability);
      reduceMotion.removeEventListener("change", updateAvailability);
      finePointer.removeEventListener("change", resetGaze);
      window.removeEventListener("pointermove", follow);
      window.removeEventListener("blur", resetGaze);
      document.documentElement.removeEventListener("pointerleave", resetGaze);
    };
  }, [stage, awake, active, phase]);

  useEffect(() => {
    if (reaction) play.current?.(reaction.kind, true);
  }, [reaction]);

  useSpeechSway(speech, active && awake && phase === "answering");
}

function useSpeechSway(speech: RefObject<SVGGElement | null>, speaking: boolean) {
  const animation = useRef<Animation | null>(null);

  useEffect(() => () => animation.current?.cancel(), []);

  useEffect(() => {
    const element = speech.current;
    if (!element || (!speaking && !animation.current)) return;
    const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");

    function synchronize() {
      if (!element) return;
      const canMove = !reducedMotion.matches && !document.hidden;
      const from = canMove && animation.current ? getComputedStyle(element).transform : "none";
      animation.current?.cancel();
      animation.current = null;
      if (!canMove) return;
      if (!speaking) {
        if (from !== "none") {
          animation.current = element.animate([{ transform: from }, { transform: "none" }], {
            duration: 320,
            easing: "cubic-bezier(0.24, 0.58, 0.34, 1)",
          });
        }
        return;
      }

      const accent = "translate(2px,-2.5px) rotate(5.2deg)";
      const entrance = element.animate([{ transform: from }, { transform: accent }], {
        duration: 185,
        easing: "ease-in-out",
        fill: "forwards",
      });
      animation.current = entrance;
      entrance.onfinish = () => {
        if (animation.current !== entrance) return;
        animation.current = element.animate(
          [
            { transform: accent, easing: "ease-in-out" },
            {
              offset: 0.27,
              transform: "translate(-2px,1px) rotate(-5.5deg)",
              easing: "ease-in-out",
            },
            {
              offset: 0.49,
              transform: "translate(1px,-3.2px) rotate(6.5deg)",
              easing: "ease-in-out",
            },
            {
              offset: 0.76,
              transform: "translate(-1.6px,0.7px) rotate(-4.1deg)",
              easing: "ease-in-out",
            },
            { transform: accent },
          ],
          { duration: 940, iterations: Infinity },
        );
        entrance.cancel();
      };
    }

    synchronize();
    reducedMotion.addEventListener("change", synchronize);
    document.addEventListener("visibilitychange", synchronize);
    return () => {
      reducedMotion.removeEventListener("change", synchronize);
      document.removeEventListener("visibilitychange", synchronize);
    };
  }, [speech, speaking]);
}
