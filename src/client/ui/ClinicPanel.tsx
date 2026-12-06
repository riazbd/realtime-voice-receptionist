import { useMemo, useState } from "react";
import type { Appointment, ClinicState } from "../clinic/useClinic";
import { ago, callOutcome, dayKey, dayLabel, formatPhone, timeLabel } from "../format";

type Tab = "schedule" | "messages" | "calls";

interface Props {
  clinic: ClinicState | null;
  offline: boolean;
  fresh: Set<string>;
  tz: string;
  onCancel: (id: string) => Promise<boolean>;
}

export function ClinicPanel({ clinic, offline, fresh, tz, onCancel }: Props) {
  const [tab, setTab] = useState<Tab>("schedule");
  const upcoming = useMemo(() => upcomingByDay(clinic?.appointments ?? [], tz), [clinic, tz]);
  const messages = useMemo(() => inbox(clinic), [clinic]);
  const bookedCount = upcoming.reduce((n, d) => n + d.items.filter((a) => a.status !== "cancelled").length, 0);

  const tabs: Array<{ id: Tab; label: string; count: number }> = [
    { id: "schedule", label: "Schedule", count: bookedCount },
    { id: "messages", label: "Messages", count: messages.length },
    { id: "calls", label: "Calls", count: clinic?.calls.length ?? 0 },
  ];

  return (
    <aside className="clinic" aria-labelledby="clinic-title">
      <header className="clinic-head">
        <h2 id="clinic-title">At the clinic</h2>
        <p>Updates live as Riley works.</p>
      </header>
      <div className="tabs" role="tablist" aria-label="Clinic records">
        {tabs.map((t) => (
          <button
            key={t.id}
            type="button"
            role="tab"
            id={`tab-${t.id}`}
            aria-selected={tab === t.id}
            aria-controls={`panel-${t.id}`}
            onClick={() => setTab(t.id)}
          >
            {t.label}
            <span className="count">{t.count}</span>
          </button>
        ))}
      </div>

      <div className="clinic-body" role="tabpanel" id={`panel-${tab}`} aria-labelledby={`tab-${tab}`}>
        {offline || clinic?.dbConnected === false ? (
          <Empty title="The clinic's records aren't connected">
            Start the database with <code>npm run db:up</code>. Riley can still talk, but she can't see or book appointments
            until it's running.
          </Empty>
        ) : !clinic ? (
          <p className="loading">Loading the schedule…</p>
        ) : tab === "schedule" ? (
          <Schedule days={upcoming} fresh={fresh} tz={tz} onCancel={onCancel} />
        ) : tab === "messages" ? (
          <Messages items={messages} tz={tz} />
        ) : (
          <Calls calls={clinic.calls} tz={tz} />
        )}
      </div>
    </aside>
  );
}

function Schedule({
  days,
  fresh,
  tz,
  onCancel,
}: {
  days: Array<{ key: string; label: string; items: Appointment[] }>;
  fresh: Set<string>;
  tz: string;
  onCancel: (id: string) => Promise<boolean>;
}) {
  const [confirming, setConfirming] = useState<string | null>(null);
  if (!days.length) {
    return <Empty title="Nothing booked yet">Call Riley and book a visit. It shows up here the moment she confirms it.</Empty>;
  }
  return (
    <div className="schedule">
      {days.map((day) => (
        <section key={day.key} className="day">
          <h3>{day.label}</h3>
          <ul>
            {day.items.map((a) => {
              const cancelled = a.status === "cancelled";
              const isNew = fresh.has(a.id) && !cancelled;
              return (
                <li key={a.id} className="appt" data-new={isNew || undefined} data-cancelled={cancelled || undefined}>
                  <time dateTime={a.starts_at}>{timeLabel(a.starts_at, tz)}</time>
                  <div className="appt-main">
                    <span className="patient">{a.patient_name}</span>
                    <span className="detail">
                      {capitalize(a.reason)} with {a.provider_name}
                    </span>
                    {isNew ? <span className="badge">Just booked by Riley</span> : null}
                    {cancelled ? <span className="badge muted">Cancelled</span> : null}
                  </div>
                  {!cancelled ? (
                    confirming === a.id ? (
                      <span className="confirm">
                        <button type="button" className="link danger" onClick={() => void onCancel(a.id).then(() => setConfirming(null))}>
                          Cancel visit
                        </button>
                        <button type="button" className="link" onClick={() => setConfirming(null)}>
                          Keep
                        </button>
                      </span>
                    ) : (
                      <button type="button" className="link reveal" onClick={() => setConfirming(a.id)} aria-label={`Cancel ${a.patient_name}'s visit`}>
                        Cancel
                      </button>
                    )
                  ) : null}
                </li>
              );
            })}
          </ul>
        </section>
      ))}
    </div>
  );
}

function Messages({ items, tz }: { items: InboxItem[]; tz: string }) {
  if (!items.length) {
    return <Empty title="No messages yet">Ask Riley to text you a confirmation, or leave a message for the front desk.</Empty>;
  }
  return (
    <ul className="feed">
      {items.map((m) => (
        <li key={m.id}>
          <p className="feed-head">
            <span>{m.kind === "text" ? `Text to ${formatPhone(m.who)}` : `Message from ${m.who}`}</span>
            <time dateTime={m.at}>{ago(m.at, tz)}</time>
          </p>
          <p className="feed-body">{m.body}</p>
          {m.note ? <p className="feed-note">{m.note}</p> : null}
        </li>
      ))}
    </ul>
  );
}

function Calls({ calls, tz }: { calls: ClinicState["calls"]; tz: string }) {
  if (!calls.length) return <Empty title="No calls yet">Every call Riley takes is listed here.</Empty>;
  return (
    <ul className="feed">
      {calls.map((c) => {
        const minutes = c.ended_at ? Math.max(1, Math.round((new Date(c.ended_at).getTime() - new Date(c.started_at).getTime()) / 60_000)) : null;
        const browser = !c.caller_number || c.caller_number.replace(/\D/g, "") === "15550100100";
        return (
          <li key={c.id} data-live={!c.ended_at || undefined}>
            <p className="feed-head">
              <span>{browser ? "Call from this website" : `Call from ${formatPhone(c.caller_number)}`}</span>
              <time dateTime={c.started_at}>{ago(c.started_at, tz)}</time>
            </p>
            <p className="feed-body">
              {callOutcome(c.outcome, !!c.ended_at)}
              {minutes ? `, ${minutes} min` : ""}
            </p>
          </li>
        );
      })}
    </ul>
  );
}

function Empty({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div className="empty">
      <p className="empty-title">{title}</p>
      <p>{children}</p>
    </div>
  );
}

interface InboxItem {
  id: string;
  kind: "text" | "message";
  who: string;
  body: string;
  at: string;
  note: string | null;
}

function inbox(clinic: ClinicState | null): InboxItem[] {
  if (!clinic) return [];
  const texts: InboxItem[] = clinic.smsOutbox.map((s) => ({
    id: `s${s.id}`,
    kind: "text",
    who: s.phone,
    body: s.message,
    at: s.created_at,
    note: s.status.startsWith("failed") ? "Not delivered" : s.status.startsWith("queued") ? "Saved here. No SMS service is connected, so it wasn't sent." : null,
  }));
  const notes: InboxItem[] = clinic.messages.map((m) => ({
    id: `m${m.id}`,
    kind: "message",
    who: m.name,
    body: m.message,
    at: m.created_at,
    note: m.phone ? `Call back on ${formatPhone(m.phone)}` : null,
  }));
  return [...texts, ...notes].sort((a, b) => b.at.localeCompare(a.at));
}

function upcomingByDay(appointments: Appointment[], tz: string) {
  const today = dayKey(new Date().toISOString(), tz);
  const days = new Map<string, { key: string; label: string; items: Appointment[] }>();
  for (const a of appointments) {
    const key = dayKey(a.starts_at, tz);
    if (key < today) continue;
    if (!days.has(key)) days.set(key, { key, label: dayLabel(a.starts_at, tz), items: [] });
    days.get(key)!.items.push(a);
  }
  return [...days.values()].sort((a, b) => a.key.localeCompare(b.key));
}

function capitalize(text: string): string {
  return text ? text[0]!.toUpperCase() + text.slice(1) : text;
}
