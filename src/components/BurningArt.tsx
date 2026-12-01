import { useEffect, useRef, useState, type RefObject } from "react";
import "./BurningArt.css";

export type BurningArtStatus = "loading" | "webgl" | "fallback" | "unavailable";

export interface BurningArtProps {
  src: string;
  className?: string;
  /** Pointer listeners cover the containing card, while coordinates use the canvas. */
  surface?: RefObject<HTMLElement | null>;
  onStatusChange?: (status: BurningArtStatus) => void;
}

const vertexSource = `attribute vec2 aPos;
varying vec2 vUv;
void main(){vUv=aPos*0.5+0.5;gl_Position=vec4(aPos,0.0,1.0);}`;
const fragmentSource = `precision highp float;
uniform sampler2D uTex;
uniform float uTime;
uniform vec2 uPointer;
uniform float uHeat;
varying vec2 vUv;
float hash(vec2 p){return fract(sin(dot(p,vec2(127.1,311.7)))*43758.5453123);}
float noise(vec2 p){vec2 i=floor(p),f=fract(p);vec2 u=f*f*(3.0-2.0*f);return mix(mix(hash(i),hash(i+vec2(1,0)),u.x),mix(hash(i+vec2(0,1)),hash(i+vec2(1,1)),u.x),u.y);}
float fbm(vec2 p){float v=0.0,a=0.5;for(int i=0;i<4;i++){v+=a*noise(p);p=p*2.03+vec2(17.0,9.2);a*=0.5;}return v;}
void main(){
float t=uTime;vec2 uv=vUv;
float edge=clamp(distance(vUv,vec2(0.5))*1.6,0.0,1.0);
float heat=uHeat*smoothstep(0.2,0.02,distance(vUv,uPointer));
float amp=0.004+0.022*edge*edge+0.012*heat;
uv.x+=sin(uv.y*9.0+t*2.2)*amp;
uv.y+=sin(uv.x*12.0-t*2.7)*amp*0.85;
uv+=(vec2(fbm(vUv*3.0+vec2(t*0.35,0.0)),fbm(vUv*3.0+vec2(0.0,t*0.31)+31.7))-0.5)*0.03*edge;
vec4 img=texture2D(uTex,uv);
float n=fbm(uv*4.5+vec2(t*0.3,-t*0.48));
float breathe=0.78+0.22*sin(t*1.1+n*7.0);
float burn=min(edge*breathe*0.85+heat*0.45,1.05);
float d=n-(1.0-burn);
float hole=smoothstep(0.0,0.07,d);
float rim=smoothstep(-0.11,0.0,d)*(1.0-hole);
float charr=smoothstep(-0.26,-0.08,d)*(1.0-rim)*(1.0-hole);
vec3 ember=mix(vec3(1.0,0.38,0.08),vec3(1.0,0.85,0.35),smoothstep(-0.05,0.0,d));
vec3 col=img.rgb;
col=mix(col,col*vec3(0.32,0.24,0.22),charr*0.75);
col=mix(col,ember,rim);col+=ember*rim*0.6;
float alpha=1.0-hole;
float gate=smoothstep(0.12,0.5,edge*breathe)+heat;
for(int i=0;i<3;i++){
float fi=float(i);
vec2 sp=vUv*(13.0+fi*8.0)+vec2(-t*(0.8+fi*0.5),-t*(2.0+fi*1.1));
vec2 cell=floor(sp);float sh=hash(cell+fi*13.7);
if(sh>0.7){
vec2 pos=0.2+0.6*vec2(hash(cell+3.1),hash(cell+7.7));
pos.x+=sin(t*(2.0+sh*3.0)+sh*20.0)*0.08;
float a=sh*6.2831+t*(1.2+sh*2.0);
vec2 r=mat2(cos(a),-sin(a),sin(a),cos(a))*(fract(sp)-pos);
float body=smoothstep(0.17,0.03,length(r*vec2(1.0,2.6)));
float life=fract(t*(0.35+sh*0.5)+sh*11.0);
float glow=smoothstep(0.0,0.1,life)*(1.0-smoothstep(0.5,0.95,life));
float flicker=0.75+0.25*sin(t*11.0+sh*40.0);
float lum=body*glow*flicker*min(gate,1.2);
col+=mix(vec3(1.0,0.4,0.07),vec3(1.0,0.93,0.55),glow*flicker)*lum;
alpha=max(alpha,lum*0.95);
}}
float r=distance(vUv,vec2(0.5))*2.0;
alpha*=1.0-smoothstep(0.15,1.0,r);
gl_FragColor=vec4(clamp(col,0.0,1.0)*alpha,alpha);
}`;

type Resources = {
  program: WebGLProgram;
  shaders: WebGLShader[];
  buffer: WebGLBuffer;
  texture: WebGLTexture;
  time: WebGLUniformLocation | null;
  pointer: WebGLUniformLocation | null;
  heat: WebGLUniformLocation | null;
};

export function BurningArt({ src, className = "", surface, onStatusChange }: BurningArtProps) {
  const stageRef = useRef<HTMLDivElement>(null);
  const pictureRef = useRef<HTMLImageElement>(null);
  const [renderState, setRenderState] = useState<{ src: string; status: BurningArtStatus }>({ src, status: "loading" });
  const status = renderState.src === src ? renderState.status : "loading";
  useEffect(() => { onStatusChange?.(status); }, [status, onStatusChange]);
  useEffect(() => {
    const stage = stageRef.current;
    const picture = pictureRef.current;
    if (!stage || !picture) return;
    let disposed = false;
    const publish = (status: BurningArtStatus) => {
      if (!disposed) setRenderState({ src, status });
    };
    // Decode the same image used by the fallback and the WebGL texture.
    // The parent may reveal the card only after one renderer is usable.
    function watchPicture(onDecoded: () => void) {
      let decoding = false;
      const failed = () => publish("unavailable");
      const loaded = async () => {
        if (decoding || disposed) return;
        decoding = true;
        try {
          await picture!.decode();
          if (!disposed) onDecoded();
        } catch { failed(); }
      };
      picture!.addEventListener("load", loaded);
      picture!.addEventListener("error", failed);
      if (picture!.complete) {
        if (picture!.naturalWidth) void loaded();
        else failed();
      }
      return () => {
        picture!.removeEventListener("load", loaded);
        picture!.removeEventListener("error", failed);
      };
    }
    // An effect owns its canvas as well as its context. StrictMode can replay
    // setup immediately after cleanup; a lost context cannot be reused on the
    // same canvas while its asynchronous loss event is still pending.
    const canvas = document.createElement("canvas");
    canvas.className = "burning-art-canvas";
    stage.append(canvas);
    publish("loading");
    let gl: WebGLRenderingContext | null;
    try {
      gl = canvas.getContext("webgl", { alpha: true, antialias: false, depth: false, stencil: false, premultipliedAlpha: true });
    } catch { gl = null; }
    if (!gl) {
      canvas.remove();
      const unwatch = watchPicture(() => publish("fallback"));
      return () => { disposed = true; unwatch(); };
    }
    const context = gl;
    const host = surface?.current ?? canvas;
    const motion = window.matchMedia("(prefers-reduced-motion: reduce)");
    let lost = false, loaded = false, painted = false, imageDecoded = false;
    let onScreen = typeof IntersectionObserver === "undefined";
    let frame: number | null = null, time = 4, previous = 0;
    let resources: Resources | null = null;
    const target = { x: 0.5, y: 0.5, heat: 0 };
    const eased = { ...target };

    function stop() {
      if (frame !== null) cancelAnimationFrame(frame);
      frame = null;
      previous = 0;
    }
    function disposeResources() {
      if (!resources) return;
      context.deleteTexture(resources.texture);
      context.deleteBuffer(resources.buffer);
      context.deleteProgram(resources.program);
      for (const shader of resources.shaders) context.deleteShader(shader);
      resources = null;
    }
    function initialize() {
      disposeResources();
      const shaders: WebGLShader[] = [];
      let program: WebGLProgram | null = null, buffer: WebGLBuffer | null = null, texture: WebGLTexture | null = null;
      try {
        for (const [type, source] of [[context.VERTEX_SHADER, vertexSource], [context.FRAGMENT_SHADER, fragmentSource]] as const) {
          const shader = context.createShader(type);
          if (!shader) throw new Error("Shader unavailable");
          shaders.push(shader);
          context.shaderSource(shader, source);
          context.compileShader(shader);
          if (!context.getShaderParameter(shader, context.COMPILE_STATUS)) throw new Error("Shader compilation failed");
        }
        program = context.createProgram();
        if (!program) throw new Error("Program unavailable");
        for (const shader of shaders) context.attachShader(program, shader);
        context.bindAttribLocation(program, 0, "aPos");
        context.linkProgram(program);
        if (!context.getProgramParameter(program, context.LINK_STATUS)) throw new Error("Program linking failed");
        buffer = context.createBuffer();
        texture = context.createTexture();
        if (!buffer || !texture) throw new Error("Graphics resources unavailable");
        context.useProgram(program);
        context.bindBuffer(context.ARRAY_BUFFER, buffer);
        context.bufferData(context.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), context.STATIC_DRAW);
        context.enableVertexAttribArray(0);
        context.vertexAttribPointer(0, 2, context.FLOAT, false, 0, 0);
        context.activeTexture(context.TEXTURE0);
        context.bindTexture(context.TEXTURE_2D, texture);
        context.texParameteri(context.TEXTURE_2D, context.TEXTURE_WRAP_S, context.CLAMP_TO_EDGE);
        context.texParameteri(context.TEXTURE_2D, context.TEXTURE_WRAP_T, context.CLAMP_TO_EDGE);
        context.texParameteri(context.TEXTURE_2D, context.TEXTURE_MIN_FILTER, context.LINEAR);
        context.texParameteri(context.TEXTURE_2D, context.TEXTURE_MAG_FILTER, context.LINEAR);
        context.pixelStorei(context.UNPACK_FLIP_Y_WEBGL, true);
        context.uniform1i(context.getUniformLocation(program, "uTex"), 0);
        resources = { program, shaders, buffer, texture,
          time: context.getUniformLocation(program, "uTime"),
          pointer: context.getUniformLocation(program, "uPointer"),
          heat: context.getUniformLocation(program, "uHeat") };
        return true;
      } catch {
        if (texture) context.deleteTexture(texture);
        if (buffer) context.deleteBuffer(buffer);
        if (program) context.deleteProgram(program);
        for (const shader of shaders) context.deleteShader(shader);
        return false;
      }
    }
    function draw() {
      if (!resources || !loaded || lost || disposed) return;
      context.viewport(0, 0, canvas!.width, canvas!.height);
      context.uniform1f(resources.time, motion.matches ? 4 : time);
      context.uniform2f(resources.pointer, motion.matches ? 0.5 : eased.x, motion.matches ? 0.5 : eased.y);
      context.uniform1f(resources.heat, motion.matches ? 0 : eased.heat);
      context.drawArrays(context.TRIANGLES, 0, 3);
      if (!painted) { painted = true; publish("webgl"); }
    }
    function tick(now: number) {
      frame = null;
      if (disposed || lost || !loaded || !onScreen || document.hidden || motion.matches) return;
      const dt = previous ? Math.min((now - previous) / 1000, 1 / 30) : 0;
      previous = now;
      time += dt;
      const kPos = 1 - Math.exp(-dt * 7.5), kHeat = 1 - Math.exp(-dt * 4.2);
      eased.x += (target.x - eased.x) * kPos;
      eased.y += (target.y - eased.y) * kPos;
      eased.heat += (target.heat - eased.heat) * kHeat;
      draw();
      frame = requestAnimationFrame(tick);
    }
    function run() {
      stop();
      if (disposed || lost || !loaded) return;
      // Prepare the first frame even while the card is behind its skeleton.
      if (!painted) draw();
      if (!onScreen) return;
      if (document.hidden || motion.matches) { draw(); return; }
      frame = requestAnimationFrame(tick);
    }
    function resize() {
      if (disposed) return;
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const width = Math.max(1, Math.round(canvas!.clientWidth * dpr));
      const height = Math.max(1, Math.round(canvas!.clientHeight * dpr));
      if (canvas!.width !== width || canvas!.height !== height) {
        canvas!.width = width;
        canvas!.height = height;
        run();
      }
    }
    function upload() {
      if (!resources || lost || disposed || !picture?.naturalWidth) return;
      try {
        context.bindTexture(context.TEXTURE_2D, resources.texture);
        context.texImage2D(context.TEXTURE_2D, 0, context.RGBA, context.RGBA, context.UNSIGNED_BYTE, picture);
        loaded = true;
        time = 4;
        resize();
        run();
      } catch { loaded = false; publish("fallback"); disposeResources(); }
    }
    function move(event: PointerEvent) {
      const rect = canvas!.getBoundingClientRect();
      if (!rect.width || !rect.height || motion.matches) return;
      const x = (event.clientX - rect.left) / rect.width;
      const y = 1 - (event.clientY - rect.top) / rect.height;
      const inside = x >= -0.15 && x <= 1.15 && y >= -0.15 && y <= 1.15;
      target.heat = inside ? 1 : 0;
      if (inside) { target.x = x; target.y = y; }
    }
    const leave = () => { target.heat = 0; };
    const up = (event: PointerEvent) => { if (event.pointerType !== "mouse") leave(); };
    const contextLost = (event: Event) => {
      event.preventDefault();
      lost = true;
      loaded = painted = false;
      resources = null;
      stop();
      publish(imageDecoded ? "fallback" : "loading");
    };
    const contextRestored = () => {
      if (disposed) return;
      lost = false;
      if (initialize()) {
        if (imageDecoded) upload();
      } else if (imageDecoded) publish("fallback");
    };
    canvas.addEventListener("webglcontextlost", contextLost);
    canvas.addEventListener("webglcontextrestored", contextRestored);
    host.addEventListener("pointermove", move);
    host.addEventListener("pointerdown", move);
    host.addEventListener("pointerleave", leave);
    host.addEventListener("pointercancel", leave);
    host.addEventListener("pointerup", up);
    document.addEventListener("visibilitychange", run);
    motion.addEventListener("change", run);
    window.addEventListener("resize", resize);
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(resize);
    observer?.observe(canvas);
    const intersection = typeof IntersectionObserver === "undefined" ? null : new IntersectionObserver(entries => {
      onScreen = entries.some(entry => entry.isIntersecting);
      run();
    });
    intersection?.observe(canvas);
    initialize();
    const unwatch = watchPicture(() => {
      imageDecoded = true;
      if (resources && !lost) upload();
      else publish("fallback");
    });
    resize();
    return () => {
      disposed = true;
      stop();
      unwatch();
      observer?.disconnect();
      intersection?.disconnect();
      host.removeEventListener("pointermove", move);
      host.removeEventListener("pointerdown", move);
      host.removeEventListener("pointerleave", leave);
      host.removeEventListener("pointercancel", leave);
      host.removeEventListener("pointerup", up);
      document.removeEventListener("visibilitychange", run);
      motion.removeEventListener("change", run);
      window.removeEventListener("resize", resize);
      canvas.removeEventListener("webglcontextlost", contextLost);
      canvas.removeEventListener("webglcontextrestored", contextRestored);
      disposeResources();
      // Release the context as well as resources during StrictMode and repeated
      // card mounts; otherwise browsers keep old contexts until their own GC.
      if (!context.isContextLost()) context.getExtension("WEBGL_lose_context")?.loseContext();
      canvas.remove();
    };
  }, [src, surface]);
  return <div className={`burning-art ${className}`} data-renderer={status} aria-hidden="true">
    <img ref={pictureRef} className="burning-art-fallback" src={src} crossOrigin="anonymous" alt="" draggable={false} />
    <div ref={stageRef} className="burning-art-stage" />
  </div>;
}
