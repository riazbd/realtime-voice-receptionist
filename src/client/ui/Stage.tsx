import { useEffect, useRef, useState, type FormEvent } from "react";
import { allActions, type CallState, type Phase } from "../call/state";
import { loadVad } from "../call/engine";
import { formatClock } from "../format";
import { Captions } from "./Captions";
import { VoiceLine } from "./VoiceLine";
import { EndCallIcon, KeyboardIcon, PhoneIcon, SendIcon } from "./icons";

const SUGGESTIONS = [
  "Do you have anything Friday afternoon for a cleaning?",
  "I'd like to book a checkup next week.",
  "Can you text me the details?",
  "Can I talk to someone at the front desk?",
];

const PHASE_TEXT: Record<Phase, string> = {
  idle: "",
  connecting: "Calling Riley…",
  listening: "Listening",
  you: "Hearing you",
  thinking: "Riley is thinking",
  speaking: "Riley is speaking",
  ended: "Call ended",
};

interface Props {
  call: CallState;
  phase: Phase;
  clinicName: string;
  onStart: () => void;
  onHangUp: () => void;
  onSay: (text: string) => void;
  analysers: () => { mic: AnalyserNode | null; voice: AnalyserNode | null };
}

export function Stage({ call, phase, clinicName, onStart, onHangUp, onSay, analysers }: Props) {
  const inCall = call.status === "connecting" || call.status === "live";
  const hasTranscript = call.entries.length > 0;

  if (!inCall && !hasTranscript) {
    return (
      <section className="stage stage-idle" aria-labelledby="hero-title">
        <h1 id="hero-title">Call the front desk.</h1>
        <p className="lede">
          Riley answers the phone for {clinicName}. Ask about openings, book a visit or ask for a person, out loud, the way
          you would on a real call.
        </p>
        <div className="start">
          <button type="button" className="call-button" onClick={onStart} onPointerEnter={() => void loadVad()} onFocus={() => void loadVad()}>
            <PhoneIcon />
            Call Riley
          </button>
          <p className="hint">Uses your microphone. You can also type.</p>
        </div>
        {call.endReason ? <p className="notice-inline">{call.endReason}</p> : null}
        <div className="try">
          <h2>Things to ask</h2>
          <ul>
            {SUGGESTIONS.map((s) => (
              <li key={s}>“{s}”</li>
            ))}
          </ul>
          <p className="try-note">Interrupt her whenever you like. She stops and listens, like a person would.</p>
        </div>
      </section>
    );
  }

  return (
    <section className="stage stage-call" aria-label="Call with Riley">
      <Captions entries={call.entries} interim={call.interim} thinking={phase === "thinking"} />
      {inCall ? (
        <Dock call={call} phase={phase} onHangUp={onHangUp} onSay={onSay} analysers={analysers} />
      ) : (
        <Ended call={call} onStart={onStart} />
      )}
    </section>
  );
}

function Dock({ call, phase, onHangUp, onSay, analysers }: Omit<Props, "clinicName" | "onStart">) {
  const [typing, setTyping] = useState(false);
  const [draft, setDraft] = useState("");
  const input = useRef<HTMLInputElement | null>(null);
  const now = useNow(1000);
  const live = call.status === "live";
  const micBlocked = call.mic === "blocked";

  useEffect(() => {
    if (micBlocked) setTyping(true);
  }, [micBlocked]);
  useEffect(() => {
    if (typing) input.current?.focus();
  }, [typing]);

  const send = (event: FormEvent) => {
    event.preventDefault();
    if (!draft.trim()) return;
    onSay(draft);
    setDraft("");
  };

  return (
    <div className="dock" data-phase={phase}>
      <VoiceLine phase={phase} analysers={analysers} />
      <div className="dock-row">
        <p className="phase" role="status">
          <span className="phase-dot" aria-hidden="true" />
          {PHASE_TEXT[phase]}
          {live && call.startedAt ? <span className="clock">{formatClock(now - call.startedAt)}</span> : null}
        </p>
        <div className="dock-actions">
          <button
            type="button"
            className="quiet-button"
            aria-pressed={typing}
            onClick={() => setTyping((t) => !t)}
            disabled={!live}
          >
            <KeyboardIcon />
            Type
          </button>
          <button type="button" className="end-button" onClick={onHangUp}>
            <EndCallIcon />
            End call
          </button>
        </div>
      </div>
      {micBlocked ? (
        <p className="mic-note">Your microphone is off for this page, so type to Riley instead. To talk, allow the microphone in the address bar and call again.</p>
      ) : null}
      {typing && live ? (
        <div className="type-panel">
          <form onSubmit={send}>
            <label className="visually-hidden" htmlFor="say">
              Message to Riley
            </label>
            <input
              id="say"
              ref={input}
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              placeholder="Type what you'd say…"
              autoComplete="off"
            />
            <button type="submit" aria-label="Send" disabled={!draft.trim()}>
              <SendIcon />
            </button>
          </form>
          <div className="quick">
            {SUGGESTIONS.map((s) => (
              <button key={s} type="button" onClick={() => onSay(s)}>
                {s}
              </button>
            ))}
          </div>
        </div>
      ) : null}
    </div>
  );
}

function Ended({ call, onStart }: { call: CallState; onStart: () => void }) {
  const actions = allActions(call.entries);
  const booked = actions.filter((a) => a.ok && a.tool === "book_appointment" && a.label.startsWith("Booked")).length;
  const texts = actions.filter((a) => a.ok && a.tool === "send_sms" && a.label.startsWith("Sent")).length;
  const done = [booked ? `booked ${booked === 1 ? "a visit" : `${booked} visits`}` : "", texts ? "sent a text" : ""].filter(Boolean);
  return (
    <div className="ended">
      <p>
        {call.endReason ?? "Call ended."}
        {done.length ? ` Riley ${done.join(" and ")}.` : ""}
      </p>
      <button type="button" className="call-button small" onClick={onStart}>
        <PhoneIcon />
        Call again
      </button>
    </div>
  );
}

function useNow(every: number): number {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), every);
    return () => window.clearInterval(id);
  }, [every]);
  return now;
}
