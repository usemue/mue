// Speech to text for walk-mode clips. The hub transcribes every clip itself: replies and the spoken yes that confirms
// an answer are decided on its own transcript, never on text the app sends.

export interface Transcriber {
  /** The words in a short audio clip (`type` is its MIME type, e.g. audio/ogg); empty when nothing was said. */
  transcribe(audio: Uint8Array<ArrayBuffer>, type: string): Promise<string>;
}
