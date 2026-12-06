import { percentiles, type ReplySpeed } from "../call/state";
import type { TurnTimings } from "../../shared/protocol";
import { formatSeconds } from "../format";

/** How fast Riley answered on this page, in plain words, newest first. */
export function SpeedSheet({ speeds }: { speeds: ReplySpeed[] }) {
  const measured = speeds
    .map((s) => ({ ...s, total: s.heardInMs ?? s.timings?.totalMs ?? null }))
    .filter((s): s is typeof s & { total: number } => s.total !== null);
  const summary = percentiles(measured.map((s) => s.total));
  const longest = Math.max(1, ...measured.map((s) => s.total));

  return (
    <div className="speed">
      <p className="sheet-lede">
        Timed in your browser, from the moment you finish talking (or press send) until you hear Riley. Spoken answers
        include the short pause she waits to be sure you've finished.
      </p>
      {summary ? (
        <dl className="speed-summary">
          <div>
            <dt>Usually</dt>
            <dd>{formatSeconds(summary.p50)}</dd>
          </div>
          <div>
            <dt>Slowest 1 in 20</dt>
            <dd>{formatSeconds(summary.p95)}</dd>
          </div>
          <div>
            <dt>Answers timed</dt>
            <dd>{measured.length}</dd>
          </div>
        </dl>
      ) : (
        <p className="empty-title">No answers timed yet. Call Riley and ask a few questions.</p>
      )}

      {measured.length ? (
        <ol className="speed-list" reversed>
          {[...measured].reverse().slice(0, 12).map((s) => {
            const t = s.timings;
            return (
              <li key={s.id}>
                <div className="speed-bar" style={{ ["--w" as string]: `${(s.total / longest) * 100}%` }}>
                  <span>{formatSeconds(s.total)}</span>
                </div>
                {t ? <p className="speed-detail">{explain(t)}</p> : null}
              </li>
            );
          })}
        </ol>
      ) : null}

      <p className="sheet-foot">
        Measurements from test runs on real phone audio are in the project's <a href="https://github.com/riazbd/realtime-voice-receptionist/tree/main/docs/latency" target="_blank" rel="noreferrer">latency report</a>.
      </p>
    </div>
  );
}

/** One plain sentence on where the time went. */
function explain(t: TurnTimings): string {
  if (t.answerMs != null && t.totalMs != null && t.answerMs - t.totalMs > 150) {
    return `She checked the schedule, so she said "one moment" first and gave the answer ${seconds(t.answerMs - t.totalMs)} later.`;
  }
  const parts: string[] = [];
  if (t.sttMs != null && t.sttMs > 0) parts.push(`understanding you ${seconds(t.sttMs)}`);
  if (t.llmFirstTokenMs != null) parts.push(`deciding what to say ${seconds(t.llmFirstTokenMs)}`);
  if (t.ttsFirstAudioMs != null) parts.push(`starting her voice ${seconds(t.ttsFirstAudioMs)}`);
  if (!parts.length) return "";
  const last = parts.pop()!;
  const text = parts.length ? `${parts.join(", ")} and ${last}` : last;
  return `${text[0]!.toUpperCase()}${text.slice(1)}.`;
}

function seconds(ms: number): string {
  return ms < 100 ? "under 0.1 s" : formatSeconds(ms);
}
