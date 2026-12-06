import { useEffect, useState } from "react";
import type { Notice } from "./call/state";
import { useCall } from "./call/useCall";
import { phaseOf } from "./call/state";
import { useClinic } from "./clinic/useClinic";
import { AboutSheet } from "./ui/AboutSheet";
import { ClinicPanel } from "./ui/ClinicPanel";
import { Sheet } from "./ui/Sheet";
import { SpeedSheet } from "./ui/SpeedSheet";
import { Stage } from "./ui/Stage";
import { CloseIcon } from "./ui/icons";

type Open = "speed" | "about" | null;

export function App() {
  const { state: call, start, hangUp, say, dismiss, analysers } = useCall();
  const { clinic, health, offline, fresh, cancel } = useClinic();
  const [sheet, setSheet] = useState<Open>(null);
  const phase = phaseOf(call);
  const clinicName = health?.clinic ?? "Riverside Dental";

  useEffect(() => {
    document.documentElement.dataset.phase = phase;
  }, [phase]);

  return (
    <div className="app">
      <header className="topbar">
        <p className="brand">
          <strong>{clinicName}</strong>
          <span>Front desk, answered by Riley</span>
        </p>
        <nav aria-label="More about Riley">
          <button type="button" className="nav-button" onClick={() => setSheet("speed")}>
            <span className="nav-long">How fast</span>
            <span className="nav-short">Speed</span>
          </button>
          <button type="button" className="nav-button" onClick={() => setSheet("about")}>
            <span className="nav-long">About this demo</span>
            <span className="nav-short">About</span>
          </button>
        </nav>
      </header>

      <main className="layout">
        <Stage
          call={call}
          phase={phase}
          clinicName={clinicName}
          onStart={start}
          onHangUp={hangUp}
          onSay={say}
          analysers={analysers}
        />
        <ClinicPanel clinic={clinic} offline={offline} fresh={fresh} tz={health?.tz ?? "America/New_York"} onCancel={cancel} />
      </main>

      <div className="notices" aria-live="assertive">
        {call.notices.map((n) => (
          <NoticeCard key={n.id} notice={n} onDismiss={dismiss} />
        ))}
      </div>

      <Sheet open={sheet === "speed"} title="How fast Riley answers" onClose={() => setSheet(null)}>
        <SpeedSheet speeds={call.speeds} />
      </Sheet>
      <Sheet open={sheet === "about"} title="About this demo" onClose={() => setSheet(null)}>
        <AboutSheet health={health} clinic={clinic} />
      </Sheet>
    </div>
  );
}

function NoticeCard({ notice, onDismiss }: { notice: Notice; onDismiss: (id: number) => void }) {
  useEffect(() => {
    const timer = window.setTimeout(() => onDismiss(notice.id), notice.tone === "error" ? 12_000 : 8_000);
    return () => window.clearTimeout(timer);
  }, [notice, onDismiss]);
  return (
    <div className="notice" data-tone={notice.tone} role={notice.tone === "error" ? "alert" : "status"}>
      <p>{notice.message}</p>
      <button type="button" className="icon-button" onClick={() => onDismiss(notice.id)} aria-label="Dismiss">
        <CloseIcon />
      </button>
    </div>
  );
}
