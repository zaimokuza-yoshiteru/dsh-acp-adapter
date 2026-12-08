/** Keep each matching assistant event so a later turn cannot replace proof from the receiving turn. */
export class DevinLiveReplies {
  readonly #matches: Array<{ sessionId: string; marker: string; turn: number; seq: number; exact: boolean }> = []

  observe(sessionId: string, turn: number, seq: number, text: string, markers: Iterable<string>): void {
    for (const marker of markers) {
      if (text.includes(marker)) this.#matches.push({ sessionId, marker, turn, seq, exact: text.trim() === marker })
    }
  }

  hasReply(sessionId: string, marker: string, turn: number, afterSeq: number, exact: boolean): boolean {
    return this.#matches.some(
      (reply) =>
        reply.sessionId === sessionId &&
        reply.marker === marker &&
        reply.turn === turn &&
        reply.seq > afterSeq &&
        (!exact || reply.exact),
    )
  }
}
