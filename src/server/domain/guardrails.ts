const AFFIRM =
  /(^|\b)(yes|yeah|yep|yup|correct|right|sure|okay|ok|please do|that works|that'?s right|sounds good|confirm|go ahead|book it)\b/i;
const NEGATIVE =
  /\b(no|nope|not|don'?t|doesn'?t|change|different|actually|wait|instead|cancel|hold on)\b/i;

/**
 * Per-call guardrail state. The hard rules live in code: the model cannot book
 * without a token, and the token is only accepted after an affirmative caller
 * turn that follows the readback.
 */
export class Guardrails {
  failures = 0;
  toolFailures = 0;
  lastUserText = "";
  /** What Riley last said, so "the first one" can be matched to the times she listed. */
  lastAssistantText = "";
  transferred = false;
  /** The caller is done; hang up once Riley's goodbye has played. */
  ending = false;

  noteUser(text: string): void {
    this.lastUserText = text.trim();
  }

  noteAssistant(text: string): void {
    if (text.trim()) this.lastAssistantText = text.trim();
  }

  noteFailure(): void {
    this.failures += 1;
    this.toolFailures += 1;
  }

  noteSuccess(): void {
    this.toolFailures = 0;
  }

  get shouldOfferHuman(): boolean {
    return this.failures >= 2;
  }

  /** True only for a clear affirmative with no conflicting words. */
  isAffirmative(): boolean {
    const text = this.lastUserText.toLowerCase();
    if (!text) return false;
    if (NEGATIVE.test(text)) return false;
    return AFFIRM.test(text);
  }
}
