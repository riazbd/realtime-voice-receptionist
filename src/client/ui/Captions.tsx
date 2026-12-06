import { useLayoutEffect, useMemo, useRef } from "react";
import type { Action, Entry, SpokenSentence } from "../call/state";
import { formatSeconds } from "../format";
import { AlertIcon, CheckIcon } from "./icons";

interface Props {
  entries: Entry[];
  interim: string;
  thinking: boolean;
}

/**
 * The conversation as live captions. Riley's words light up in time with her
 * voice, sentence by sentence as each becomes audible. When the caller cuts in,
 * the words she never got to say stay on screen, struck through: that is exactly
 * the part the server drops from her memory of the call.
 */
export function Captions({ entries, interim, thinking }: Props) {
  const scroller = useRef<HTMLDivElement | null>(null);
  const pinned = useRef(true);

  const onScroll = () => {
    const el = scroller.current;
    if (el) pinned.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
  };

  useLayoutEffect(() => {
    const el = scroller.current;
    if (el && pinned.current) el.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
  });

  const recentFrom = Math.max(0, lastIndexOfKind(entries, "caller", 2));

  return (
    <div className="captions" ref={scroller} onScroll={onScroll} aria-live="polite" aria-relevant="additions">
      <ol>
        {entries.map((entry, i) => {
          const past = i < recentFrom;
          if (entry.kind === "activity") {
            return (
              <li key={entry.id} className="activity" data-ok={entry.ok} data-past={past || undefined}>
                <span className="activity-mark">{entry.ok ? <CheckIcon /> : <AlertIcon />}</span>
                {entry.label}
              </li>
            );
          }
          if (entry.kind === "caller") {
            return (
              <li key={entry.id} className="line caller" data-past={past || undefined}>
                <span className="who">You{entry.typed ? <span className="typed"> (typed)</span> : null}</span>
                <p>{entry.text}</p>
              </li>
            );
          }
          return <RileyLine key={entry.id} entry={entry} past={past} />;
        })}
        {interim ? (
          <li className="line caller interim">
            <span className="who">You</span>
            <p>{interim}</p>
          </li>
        ) : null}
        {thinking && !interim ? (
          <li className="line riley thinking" aria-label="Riley is thinking">
            <span className="who">Riley</span>
            <p>
              <span className="dots" aria-hidden="true">
                <i />
                <i />
                <i />
              </span>
            </p>
          </li>
        ) : null}
      </ol>
    </div>
  );
}

function RileyLine({ entry, past }: { entry: Extract<Entry, { kind: "riley" }>; past: boolean }) {
  if (entry.cut) {
    const heard = entry.cut.heard.trim();
    const rest = entry.written.startsWith(heard) ? entry.written.slice(heard.length) : "";
    return (
      <li className="line riley cut" data-past={past || undefined}>
        <span className="who">Riley</span>
        <p>
          {heard ? <span>{heard}</span> : null}
          {rest ? <s className="unheard">{rest}</s> : null}
        </p>
        <Actions actions={entry.actions} />
        <span className="meta">You cut in. Riley only remembers the part you heard.</span>
      </li>
    );
  }
  if (!entry.sentences.length && !entry.done && !entry.actions.length) return null;
  return (
    <li className="line riley" data-past={past || undefined}>
      <span className="who">Riley</span>
      <p>{entry.sentences.length ? entry.sentences.map((s) => <Sentence key={s.id} sentence={s} />) : entry.written}</p>
      <Actions actions={entry.actions} />
      {entry.heardInMs !== null && entry.done ? <span className="meta">Answered in {formatSeconds(entry.heardInMs)}</span> : null}
    </li>
  );
}

function Actions({ actions }: { actions: Action[] }) {
  if (!actions.length) return null;
  return (
    <ul className="actions">
      {actions.map((a) => (
        <li key={a.id} className="activity" data-ok={a.ok}>
          <span className="activity-mark">{a.ok ? <CheckIcon /> : <AlertIcon />}</span>
          {a.label}
        </li>
      ))}
    </ul>
  );
}

/** Words light up across the sentence's real audio length (estimated until all audio arrives). */
function Sentence({ sentence }: { sentence: SpokenSentence }) {
  // Fixed at first render: the CSS animations start then, so delays stay relative to it.
  const elapsedAtMount = useRef(performance.now() - sentence.at);
  const words = useMemo(() => {
    const text = sentence.text.trim();
    const total = sentence.ms ?? Math.max(700, (text.length / 14) * 1000);
    let chars = 0;
    return text.split(/\s+/).map((word) => {
      const delay = (chars / Math.max(1, text.length)) * total - elapsedAtMount.current;
      chars += word.length + 1;
      return { word, delay: Math.round(delay) };
    });
  }, [sentence.text, sentence.ms]);

  return (
    <>
      {words.map((w, i) => (
        <span key={i} className="word" style={{ animationDelay: `${w.delay}ms` }}>
          {w.word}
          {/* A clause split after a dash ("Patel—does") rejoins without a space. */}
          {i === words.length - 1 && w.word.endsWith("—") ? "" : " "}
        </span>
      ))}
    </>
  );
}

function lastIndexOfKind(entries: Entry[], kind: Entry["kind"], nth: number): number {
  let seen = 0;
  for (let i = entries.length - 1; i >= 0; i--) {
    if (entries[i]!.kind === kind && ++seen === nth) return i;
  }
  return 0;
}
