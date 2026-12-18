/**
 * Shared finishing-text accumulator for one ACP session.
 *
 * Both the tool-driven peer (`peer-session.mjs`) and the one-shot provider (`provider.mjs`) report
 * the same host-side rule for a native child's output: the last non-empty assistant message is the
 * closing text, and a transport that names no message boundaries leaves the whole turn behind.
 * Keeping that boundary rule here means one place to change it, instead of two copies that drift.
 *
 * @module dsh-subagent-doubao/transcript
 */

/**
 * Collect the assistant text of one session, split into views by the message id each chunk carries.
 *
 * `turnText` is everything in arrival order, which is all a transport without message boundaries
 * can offer; `messageText` is the message still streaming, and `lastMessageText` is the last one that
 * finished.
 *
 * @returns {{
 *   turnText: string,
 *   messageText: string,
 *   messageId: string|undefined,
 *   lastMessageText: string,
 *   sawMessageId: boolean,
 *   noteChunk: (text: string, id?: string) => void,
 *   closeMessage: () => void,
 *   closingText: () => string,
 *   reset: () => void,
 * }} the accumulator.
 */
export function createTranscriptCollector () {
  return {
    turnText: '',
    messageText: '',
    messageId: undefined,
    lastMessageText: '',
    sawMessageId: false,

    /**
     * Add one streamed text chunk.
     * @param {string} text - the chunk's words.
     * @param {string} [id] - the message id the chunk belongs to.
     * @returns {void}
     */
    noteChunk (text, id) {
      this.turnText += text
      // A chunk carrying a different id than the one being accumulated means the message before it
      // is complete. An agent that sends no id at all leaves the whole turn looking like one
      // message, which is the only reading a boundary-less transport allows.
      if (id !== undefined && this.messageId !== undefined && id !== this.messageId) this.closeMessage()
      if (id !== undefined) {
        this.messageId = id
        this.sawMessageId = true
      }
      this.messageText += text
    },

    /**
     * Finish the message being accumulated and keep it as the turn's closing candidate. An empty
     * message is dropped, because it carries no words for the parent to read.
     * @returns {void}
     */
    closeMessage () {
      if (this.messageText.trim() !== '') this.lastMessageText = this.messageText
      this.messageText = ''
    },

    /**
     * The text a settled turn reports: the last message doubao wrote, which is the rule the host
     * applies to a native child's output. A transport that named no message boundaries leaves one
     * message behind, so the fallback reports the whole turn.
     * @returns {string} the closing text.
     */
    closingText () {
      this.closeMessage()
      return this.lastMessageText !== '' ? this.lastMessageText : this.turnText
    },

    /**
     * Start a fresh turn: clear every view without touching the child's other state.
     * @returns {void}
     */
    reset () {
      this.turnText = ''
      this.messageText = ''
      this.messageId = undefined
      this.sawMessageId = false
      this.lastMessageText = ''
    },
  }
}
