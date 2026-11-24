/**
 * Answers shown in the order their requests began: an answer to a request that began before the last answer shown
 * is dropped, so a slow poll cannot put back the state a later write showed. A write's answer begins as it is shown.
 */
export class AnswerOrder {
  private begun = 0;
  private shown = 0;

  /** Number a request as it begins. */
  begin(): number {
    return ++this.begun;
  }

  /** Whether the answer to request `ticket` may be shown; when it may, it is the latest shown. */
  show(ticket: number): boolean {
    if (ticket < this.shown) return false;
    this.shown = ticket;
    return true;
  }
}
