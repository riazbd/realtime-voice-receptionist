import type { ClinicState, Health } from "../clinic/useClinic";
import { serviceName } from "../format";

const REPO = "https://github.com/riazbd/realtime-voice-receptionist";

export function AboutSheet({ health, clinic }: { health: Health | null; clinic: ClinicState | null }) {
  const p = health?.providers;
  const phoneLine = health?.twilioConfigured
    ? `Connected through Twilio${health.twilioNumber ? `: ${health.twilioNumber}` : ""}`
    : health?.telnyxConfigured
      ? "Connected through Telnyx"
      : "Not connected here. The same engine answers real calls through Twilio or Telnyx once a number is added.";

  return (
    <div className="about">
      <p className="sheet-lede">
        Riley is an AI receptionist for a dental clinic. She talks in real time, books into a real database, and hands the
        call to a person when she should. Everything on this page is live.
      </p>

      <h3>What she can do</h3>
      <ul className="plain-list">
        <li>Find openings and book, move or confirm visits, without double-booking.</li>
        <li>Take a message for the front desk and text the caller a confirmation.</li>
        <li>Pass the call to staff with a short briefing, so the caller doesn't repeat themselves.</li>
        <li>Call patients with reminders, and leave a voicemail if a machine answers.</li>
        <li>Stop talking the moment you interrupt, and remember only what you actually heard.</li>
      </ul>

      <h3>Running right now</h3>
      <dl className="services">
        <div>
          <dt>Hearing</dt>
          <dd>{p ? `${serviceName("stt", p.stt.name, p.stt.model)}${health?.sttMode === "streaming" ? ", live as you speak" : ""}` : "…"}</dd>
        </div>
        <div>
          <dt>Thinking</dt>
          <dd>
            {p ? serviceName("llm", p.llm.name, p.llm.model) : "…"}
            {p?.llm.fallback ? `, with ${serviceName("llm", p.llm.fallback.name, p.llm.fallback.model)} as backup` : ""}
          </dd>
        </div>
        <div>
          <dt>Voice</dt>
          <dd>{p ? serviceName("tts", p.tts.name, p.tts.model) : "…"}</dd>
        </div>
        <div>
          <dt>Schedule</dt>
          <dd>{clinic ? (clinic.dbConnected ? "PostgreSQL, connected" : "PostgreSQL, not running") : "…"}</dd>
        </div>
        <div>
          <dt>Phone line</dt>
          <dd>{health ? phoneLine : "…"}</dd>
        </div>
      </dl>

      <h3>How it's built</h3>
      <p>
        A streaming pipeline written from scratch in TypeScript: speech recognition, a language model with tools, and speech
        synthesis, overlapped so she starts talking before she's finished thinking. Bookings are checked in code, not trusted
        to the model. No voice platform (Vapi, Retell, Pipecat) underneath.
      </p>
      <p>
        <a className="text-link" href={REPO} target="_blank" rel="noreferrer">
          Read the source and the design notes on GitHub
        </a>
      </p>
    </div>
  );
}
