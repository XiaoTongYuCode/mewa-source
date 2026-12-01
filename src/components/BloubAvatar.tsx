import { t } from '../lib/i18n';
import { useLocale } from '../lib/use-locale';
import { memo, useId, useLayoutEffect, useRef } from "react";
import { DEFAULT_AVATAR_APPEARANCE, type AvatarAppearance, type AvatarState } from "../avatar-types";
import { BotEngine, type BotFrame } from "../lib/bloub/engine";
import { COLOR_BY_ID, SHAPE_BY_ID, mixHex } from "../lib/bloub/skins";
import { NOTIF_BLUE } from "../lib/bloub/decor";
import { DEMI_VIEWBOX, RAYON } from "../lib/bloub/repere";
import { STATE_BY_ID } from "../lib/bloub/states";
import { EXPRESSION_BY_ID } from "../lib/bloub/expressions";
import "./bloub-avatar.css";

export interface BloubAvatarProps {
  appearance?: AvatarAppearance;
  state?: AvatarState;
  size?: number;
  label?: string;
  className?: string;
  playbackKey?: string;
  framing?: "animation" | "body";
}
const NS = "http://www.w3.org/2000/svg";
const VB = DEMI_VIEWBOX;
// Mewa's resting face is Bloub's “专注” preset. It affects idle only;
// animated behavior states keep their own authored expression.
const REST_EXPRESSION = EXPRESSION_BY_ID.get("attentif")!;
function node<K extends keyof SVGElementTagNameMap>(tag: K, parent: SVGElement): SVGElementTagNameMap[K] {
  const element = document.createElementNS(NS, tag);
  parent.appendChild(element);
  return element;
}
function attrs(element: SVGElement, values: Record<string, string | number>) {
  for (const [key, value] of Object.entries(values)) {
    const text = String(value);
    if (element.getAttribute(key) !== text) element.setAttribute(key, text);
  }
}
function children(parent: SVGElement, tags: string[]): SVGElement[] {
  const result: SVGElement[] = [];
  tags.forEach((tag, index) => {
    let child = parent.children[index] as SVGElement | undefined;
    if (child?.localName !== tag) {
      const replacement = document.createElementNS(NS, tag);
      if (child) parent.replaceChild(replacement, child); else parent.appendChild(replacement);
      child = replacement;
    }
    result.push(child);
  });
  while (parent.children.length > tags.length) parent.lastElementChild?.remove();
  return result;
}
function eyeColor(hex: string) {
  const rgb = hex.slice(1).match(/.{2}/g)?.map((v) => parseInt(v, 16)) ?? [0, 0, 0];
  return rgb[0] * .2126 + rgb[1] * .7152 + rgb[2] * .0722 > 170 ? "#202124" : "#ffffff";
}

/**
 * One persistent SVG and one engine per visible avatar. Animation mutates only
 * SVG attributes; it never triggers React/App renders at frame frequency.
 * The behavior controller owns state timing; there is no default demo timeline.
 */
export const BloubAvatar = memo(function BloubAvatar({
  appearance = DEFAULT_AVATAR_APPEARANCE, state = "idle", size = 48,
  label = t("AI 伙伴"), className = "", playbackKey, framing = "animation",
}: BloubAvatarProps) {
  useLocale();
  const svgRef = useRef<SVGSVGElement>(null);
  const uid = useId().replace(/[^a-zA-Z0-9_-]/g, "");
  const runtime = useRef<{ update: (next: AvatarAppearance, state: AvatarState, key?: string) => void } | null>(null);
  const initial = useRef({ appearance, state, playbackKey });

  useLayoutEffect(() => {
    const svg = svgRef.current;
    if (!svg) return;
    const initialProps = initial.current;
    let currentShape = initialProps.appearance.shape;
    let currentState = initialProps.state;
    let currentKey = initialProps.playbackKey;
    let targetInk = COLOR_BY_ID.get(initialProps.appearance.color)?.hex ?? "#3b93f0";
    let priorInk = targetInk;
    let colorAt = performance.now() / 1000;
    let stateAt = colorAt;
    let engine = new BotEngine(RAYON, currentState, SHAPE_BY_ID.get(currentShape)?.radii ?? null, REST_EXPRESSION);
    engine.reset(currentState, stateAt);
    let raf = 0;
    let visible = true;
    let disposed = false;
    const media = window.matchMedia("(prefers-reduced-motion: reduce)");
    let reduced = media.matches;
    const defs = node("defs", svg);
    const mask = node("mask", defs);
    const maskId = `bloub-${uid}`;
    attrs(mask, { id: maskId, maskUnits: "userSpaceOnUse", x: -VB, y: -VB, width: VB * 2, height: VB * 2 });
    const bodyMask = node("path", mask);
    bodyMask.setAttribute("fill", "#fff");
    const eyeMask = node("g", mask);
    eyeMask.setAttribute("fill", "#000");
    const notchMask = node("circle", mask);
    notchMask.setAttribute("fill", "#000");
    const gradients = node("g", defs);
    const backArcs = node("g", svg);
    attrs(backArcs, { fill: "none", "stroke-linecap": "round" });
    const backDots = node("g", svg);
    const body = node("g", svg);
    const paperPath = node("path", body);
    const maskedBody = node("g", body);
    maskedBody.setAttribute("mask", `url(#${maskId})`);
    const inkRect = node("rect", maskedBody);
    attrs(inkRect, { x: -VB, y: -VB, width: VB * 2, height: VB * 2 });
    // A light chosen fill still needs an edge on the white chat canvas.
    const bodyOutline = node("path", body);
    attrs(bodyOutline, { fill: "none", "vector-effect": "non-scaling-stroke", "stroke-width": .7 });
    const frontDots = node("g", svg);
    const notification = node("circle", svg);
    notification.setAttribute("fill", NOTIF_BLUE);
    const frontArcs = node("g", svg);
    attrs(frontArcs, { fill: "none", "stroke-linecap": "round" });

    function drawDots(group: SVGGElement, dots: BotFrame["dots"], ink: string) {
      const items = children(group, dots.map((dot) => dot.d ? "path" : "circle"));
      // Some states replace the whole body with tiny dots. Cream-on-white dots
      // disappear even though the idle face is readable, so only these details
      // use a deeper shade of the selected color; the body fill stays unchanged.
      const detailInk = eyeColor(ink) === "#202124" ? mixHex(ink, "#202124", .52) : ink;
      dots.forEach((dot, i) => {
        attrs(items[i], { fill: dot.color ?? (dot.depth === undefined ? detailInk : mixHex("#ffffff", detailInk, dot.depth)), opacity: dot.opacity });
        if (dot.d) attrs(items[i], { d: dot.d, transform: `translate(${dot.x} ${dot.y}) rotate(${dot.rot ?? 0}) scale(${RAYON})` });
        else attrs(items[i], { cx: dot.x, cy: dot.y, r: dot.r });
      });
    }
    const colorAtTime = (now: number) => mixHex(priorInk, targetInk, Math.min(1, Math.max(0, (now - colorAt) / .3)));
    function draw(now: number) {
      // Reduced motion keeps the state meaningful using a representative still.
      const frame = engine.sample(reduced ? stateAt + Math.max(.75, STATE_BY_ID.get(currentState)!.morph) : now);
      const ink = reduced ? targetInk : colorAtTime(now);
      attrs(bodyMask, { d: frame.bodyPath });
      const eyes = children(eyeMask, frame.eyes.map(() => "path"));
      frame.eyes.forEach((eye, i) => attrs(eyes[i], { d: eye.d, transform: eye.matrix, opacity: eye.alpha }));
      attrs(notchMask, { cx: frame.notch?.x ?? 0, cy: frame.notch?.y ?? 0, r: frame.notch?.r ?? 0 });
      attrs(body, { opacity: frame.bodyAlpha });
      attrs(paperPath, { d: frame.bodyPath, fill: eyeColor(ink) });
      attrs(inkRect, { fill: ink });
      const lightFill = eyeColor(ink) === "#202124";
      attrs(bodyOutline, { d: frame.bodyPath, stroke: lightFill ? "#6f716c" : "none", opacity: .38 });
      const defsList = children(gradients, frame.arcs.map(() => "linearGradient"));
      const backList = children(backArcs, frame.arcs.map(() => "path"));
      const frontList = children(frontArcs, frame.arcs.map(() => "path"));
      frame.arcs.forEach((arc, i) => {
        const id = `${maskId}-arc-${i}`;
        attrs(defsList[i], { id, gradientUnits: "userSpaceOnUse", x1: arc.grad.x1, y1: arc.grad.y1, x2: arc.grad.x2, y2: arc.grad.y2 });
        const stops = children(defsList[i], arc.grad.stops.map(() => "stop"));
        arc.grad.stops.forEach((color, index) => attrs(stops[index], { offset: index / (arc.grad.stops.length - 1), "stop-color": lightFill ? mixHex(color, "#202124", .12) : color }));
        const shared = { stroke: `url(#${id})`, "stroke-width": arc.width, opacity: arc.opacity };
        attrs(backList[i], { ...shared, d: arc.back });
        attrs(frontList[i], { ...shared, d: arc.front });
      });
      drawDots(backDots, frame.dotsBehind ? frame.dots : [], ink);
      drawDots(frontDots, frame.dotsBehind ? [] : frame.dots, ink);
      attrs(notification, { cx: frame.notif?.x ?? 0, cy: frame.notif?.y ?? 0, r: frame.notif?.r ?? 0 });
    }
    function tick(ms: number) {
      raf = 0;
      if (disposed || reduced || !visible || document.hidden) return;
      draw(ms / 1000);
      raf = requestAnimationFrame(tick);
    }
    function schedule() {
      cancelAnimationFrame(raf);
      raf = 0;
      if (!disposed && visible && !document.hidden) {
        draw(performance.now() / 1000);
        if (!reduced) raf = requestAnimationFrame(tick);
      }
    }
    function onMotionChange() {
      reduced = media.matches;
      if (reduced) {
        stateAt = performance.now() / 1000;
        engine = new BotEngine(RAYON, currentState, SHAPE_BY_ID.get(currentShape)?.radii ?? null, REST_EXPRESSION);
        engine.reset(currentState, stateAt);
      }
      schedule();
    }
    const observer = typeof IntersectionObserver !== "undefined" ? new IntersectionObserver(([entry]) => {
      visible = entry.isIntersecting;
      schedule();
    }, { rootMargin: "32px" }) : null;
    observer?.observe(svg);
    media.addEventListener("change", onMotionChange);
    document.addEventListener("visibilitychange", schedule);
    runtime.current = { update(next, nextState, key) {
      const now = performance.now() / 1000;
      const ink = COLOR_BY_ID.get(next.color)?.hex ?? "#3b93f0";
      if (ink !== targetInk) {
        priorInk = colorAtTime(now);
        targetInk = ink;
        colorAt = now;
      }
      const shapeChanged = currentShape !== next.shape;
      currentShape = next.shape;
      const replay = key !== currentKey && key !== undefined && !key.startsWith("auto:");
      if (nextState !== currentState || replay) {
        engine.setState(nextState, now, replay && nextState === currentState);
        stateAt = now;
      }
      currentState = nextState;
      currentKey = key;
      if (shapeChanged) engine.setShape(SHAPE_BY_ID.get(currentShape)?.radii ?? null, now);
      if (reduced) {
        engine = new BotEngine(RAYON, currentState, SHAPE_BY_ID.get(currentShape)?.radii ?? null, REST_EXPRESSION);
        stateAt = now;
        engine.reset(currentState, now);
      }
      schedule();
    } };
    schedule();
    return () => {
      disposed = true;
      cancelAnimationFrame(raf);
      observer?.disconnect();
      media.removeEventListener("change", onMotionChange);
      document.removeEventListener("visibilitychange", schedule);
      runtime.current = null;
      svg.replaceChildren();
    };
  }, [uid]);

  useLayoutEffect(() => runtime.current?.update(appearance, state, playbackKey), [appearance.shape, appearance.color, state, playbackKey]);
  // Compact identity surfaces size the resting body like a photo. Animation
  // decorations retain the full mask bounds and can overflow the SVG viewport.
  const viewRadius = framing === "body" ? RAYON : VB;
  return <svg ref={svgRef} className={`bloub-avatar ${className}`} width={size} height={size}
    viewBox={`${-viewRadius} ${-viewRadius} ${viewRadius * 2} ${viewRadius * 2}`}
    role="img" aria-label={label} data-avatar-state={state} data-avatar-expression={state === "idle" ? REST_EXPRESSION.id : undefined} data-avatar-shape={appearance.shape} data-avatar-color={appearance.color} />;
});
