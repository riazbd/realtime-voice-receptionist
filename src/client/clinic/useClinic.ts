import { useCallback, useEffect, useRef, useState } from "react";
import type { DashboardServerMessage } from "../../shared/protocol";

export interface Appointment {
  id: string;
  provider_name: string;
  patient_name: string;
  starts_at: string;
  duration_min: number;
  status: string;
  reason: string;
  created_at: string;
}

export interface ClinicState {
  dbConnected: boolean;
  appointments: Appointment[];
  messages: Array<{ id: string; name: string; phone: string; message: string; status: string; created_at: string }>;
  smsOutbox: Array<{ id: string; phone: string; message: string; status: string; created_at: string }>;
  calls: Array<{ id: string; started_at: string; ended_at: string | null; caller_number: string | null; outcome: string | null }>;
}

export interface Health {
  clinic: string;
  tz: string;
  sttMode: "streaming" | "utterance";
  twilioConfigured: boolean;
  twilioNumber: string | null;
  telnyxConfigured: boolean;
  transferMode: "warm" | "cold";
  providers: {
    stt: { name: string; model?: string };
    llm: { name: string; model?: string; fallback?: { name: string; model?: string } };
    tts: { name: string; model?: string; transport?: string };
  };
}

/**
 * The clinic's live state: schedule, messages, calls. Refreshes when the server
 * says something changed (booking, cancellation, message, call end), with a slow
 * poll as a safety net. Bookings that appear after the page loaded are marked new.
 */
export function useClinic() {
  const [clinic, setClinic] = useState<ClinicState | null>(null);
  const [health, setHealth] = useState<Health | null>(null);
  const [offline, setOffline] = useState(false);
  const [fresh, setFresh] = useState<Set<string>>(new Set());
  const known = useRef<Set<string> | null>(null);

  const refresh = useCallback(async () => {
    try {
      const res = await fetch("/api/clinic/state", { cache: "no-store" });
      if (!res.ok) throw new Error(String(res.status));
      const data = (await res.json()) as ClinicState;
      const ids = new Set(data.appointments.map((a) => a.id));
      if (known.current) {
        const added = [...ids].filter((id) => !known.current!.has(id));
        if (added.length) setFresh((prev) => new Set([...prev, ...added]));
      }
      known.current = ids;
      setClinic(data);
      setOffline(false);
    } catch {
      setOffline(true);
    }
  }, []);

  useEffect(() => {
    void refresh();
    void fetch("/api/health")
      .then((r) => (r.ok ? (r.json() as Promise<Health>) : null))
      .then((h) => h && setHealth(h))
      .catch(() => {});

    let socket: WebSocket | null = null;
    let retry: number | null = null;
    let closed = false;
    let reconnecting = false;
    const connect = () => {
      socket = new WebSocket(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/ws/dashboard`);
      // Back after a drop: catch up on anything that changed meanwhile.
      socket.onopen = () => {
        if (reconnecting) void refresh();
      };
      socket.onmessage = (event) => {
        try {
          const msg = JSON.parse(String(event.data)) as DashboardServerMessage;
          if (msg.type !== "event") return;
          const kind = msg.event.kind;
          if (kind === "clinic_updated" || kind === "call_started" || kind === "call_ended") void refresh();
        } catch {
          /* ignore */
        }
      };
      socket.onclose = () => {
        if (closed) return;
        reconnecting = true;
        retry = window.setTimeout(connect, 3_000);
      };
    };
    connect();
    const poll = window.setInterval(() => void refresh(), 20_000);
    return () => {
      closed = true;
      socket?.close();
      if (retry !== null) window.clearTimeout(retry);
      window.clearInterval(poll);
    };
  }, [refresh]);

  const cancel = useCallback(
    async (id: string) => {
      const res = await fetch(`/api/appointments/${id}/cancel`, { method: "POST" });
      await refresh();
      return res.ok;
    },
    [refresh],
  );

  return { clinic, health, offline, fresh, refresh, cancel };
}
