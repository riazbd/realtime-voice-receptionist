import { useEffect, useRef } from "react";
import type { Phase } from "../call/state";

interface Props {
  phase: Phase;
  analysers: () => { mic: AnalyserNode | null; voice: AnalyserNode | null };
}

/**
 * A single line that moves with whoever is talking: Riley's voice in her color,
 * the caller's microphone in ink. Flat and still when nobody is.
 */
export function VoiceLine({ phase, analysers }: Props) {
  const canvas = useRef<HTMLCanvasElement | null>(null);
  const phaseRef = useRef(phase);
  phaseRef.current = phase;
  const live = phase !== "idle" && phase !== "ended" && phase !== "connecting";

  useEffect(() => {
    const el = canvas.current;
    const g = el?.getContext("2d");
    if (!el || !g) return;
    let raf = 0;
    let data: Uint8Array<ArrayBuffer> | null = null;
    let smooth: Float32Array | null = null;
    const styles = getComputedStyle(el);

    const draw = () => {
      const dpr = window.devicePixelRatio || 1;
      const w = el.clientWidth;
      const h = el.clientHeight;
      if (el.width !== Math.round(w * dpr) || el.height !== Math.round(h * dpr)) {
        el.width = Math.round(w * dpr);
        el.height = Math.round(h * dpr);
      }
      g.setTransform(dpr, 0, 0, dpr, 0, 0);
      g.clearRect(0, 0, w, h);

      const p = phaseRef.current;
      const { mic, voice } = analysers();
      const source = p === "speaking" ? voice : live ? mic : null;
      const points = 96;
      if (!smooth || smooth.length !== points) smooth = new Float32Array(points);

      if (source) {
        if (!data || data.length !== source.fftSize) data = new Uint8Array(source.fftSize);
        source.getByteTimeDomainData(data);
      }
      for (let i = 0; i < points; i++) {
        let v = 0;
        if (source && data) {
          const idx = Math.floor((i / (points - 1)) * (data.length - 1));
          v = (data[idx]! - 128) / 128;
        }
        // Ease toward the new value so the line breathes instead of jittering.
        smooth[i] = smooth[i]! + (v - smooth[i]!) * 0.35;
      }

      const color =
        p === "speaking" ? styles.getPropertyValue("--gum-voice") : p === "you" ? styles.getPropertyValue("--petrol") : styles.getPropertyValue("--line-strong");
      g.strokeStyle = color.trim() || "#999";
      g.lineWidth = p === "speaking" || p === "you" ? 2.5 : 1.5;
      g.lineJoin = "round";
      g.beginPath();
      const mid = h / 2;
      // Taper at both ends so the line reads as one gesture.
      for (let i = 0; i < points; i++) {
        const x = (i / (points - 1)) * w;
        const taper = Math.sin((i / (points - 1)) * Math.PI);
        const y = mid + smooth[i]! * (h * 1.6) * taper;
        if (i === 0) g.moveTo(x, y);
        else g.lineTo(x, y);
      }
      g.stroke();
      if (live) raf = requestAnimationFrame(draw);
    };
    draw();
    return () => cancelAnimationFrame(raf);
  }, [live, analysers]);

  return <canvas ref={canvas} className="voice-line" aria-hidden="true" />;
}
