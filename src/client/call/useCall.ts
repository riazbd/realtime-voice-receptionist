import { useCallback, useEffect, useReducer, useRef } from "react";
import { CallEngine } from "./engine";
import { callReducer, initialCallState } from "./state";

/** React binding for one CallEngine at a time. */
export function useCall() {
  const [state, dispatch] = useReducer(callReducer, initialCallState);
  const engine = useRef<CallEngine | null>(null);

  const start = useCallback(() => {
    if (engine.current) return;
    dispatch({ type: "begin", at: Date.now() });
    const next = new CallEngine((event) => {
      dispatch({ type: "engine", event });
      if (event.type === "status" && event.status === "ended" && engine.current === next) engine.current = null;
    });
    engine.current = next;
    void next.start();
  }, []);

  const hangUp = useCallback(() => engine.current?.hangUp(), []);
  const say = useCallback((text: string) => engine.current?.say(text), []);
  const dismiss = useCallback((id: number) => dispatch({ type: "dismiss", id }), []);
  const analysers = useCallback(
    () => ({ mic: engine.current?.micAnalyser ?? null, voice: engine.current?.voiceAnalyser ?? null }),
    [],
  );

  useEffect(() => {
    const leave = () => engine.current?.hangUp();
    window.addEventListener("pagehide", leave);
    return () => {
      window.removeEventListener("pagehide", leave);
      leave();
    };
  }, []);

  return { state, start, hangUp, say, dismiss, analysers };
}
