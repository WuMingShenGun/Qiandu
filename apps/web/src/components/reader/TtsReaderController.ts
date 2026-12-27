import type { PreSplitSentence } from '@qiandu/shared';
interface TtsState {
  playing: boolean;
  paused: boolean;
  rate: number;
  activeId: string | null;
  supported: boolean;
}
export class TtsReaderController {
  readonly supported =
    typeof window !== 'undefined' &&
    'speechSynthesis' in window &&
    'SpeechSynthesisUtterance' in window;
  private sentences: readonly PreSplitSentence[] = [];
  private texts: ReadonlyMap<string, string> = new Map();
  private index = 0;
  private chapter = '';
  private listeners = new Set<(state: TtsState) => void>();
  private paused = false;
  private playing = false;
  private rate = 1;
  private speakGeneration = 0;
  get state(): TtsState {
    return {
      playing: this.playing,
      paused: this.paused,
      rate: this.rate,
      activeId: this.sentences[this.index]?.sentenceId ?? null,
      supported: this.supported,
    };
  }
  subscribe(listener: (state: TtsState) => void) {
    this.listeners.add(listener);
    listener(this.state);
    return () => {
      this.listeners.delete(listener);
    };
  }
  private emit() {
    for (const listener of this.listeners) listener(this.state);
  }
  setChapter(
    id: string,
    sentences: readonly PreSplitSentence[],
    texts: ReadonlyMap<string, string>,
  ) {
    if (id === this.chapter) {
      if (this.sentences.length === 0 && sentences.length > 0) {
        this.sentences = sentences;
        this.texts = texts;
        this.index = 0;
        this.emit();
      }
      return;
    }
    this.stop();
    this.chapter = id;
    this.sentences = sentences;
    this.texts = texts;
    this.index = 0;
    this.emit();
  }
  play() {
    if (!this.supported || !this.sentences.length) return;
    if (this.paused) {
      window.speechSynthesis.resume();
      this.paused = false;
      this.emit();
      return;
    }
    this.playing = true;
    this.speak();
  }
  private speak() {
    const sentence = this.sentences[this.index];
    if (!sentence) {
      this.speakGeneration += 1;
      this.playing = false;
      this.paused = false;
      this.emit();
      return;
    }
    const generation = ++this.speakGeneration;
    window.speechSynthesis.cancel();
    const utterance = new SpeechSynthesisUtterance(
      this.texts.get(sentence.sentenceId) ?? '',
    );
    utterance.rate = this.rate;
    utterance.onend = () => {
      if (generation !== this.speakGeneration || !this.playing) return;
      this.index += 1;
      this.speak();
    };
    utterance.onerror = () => {
      if (generation !== this.speakGeneration) return;
      this.playing = false;
      this.paused = false;
      this.emit();
    };
    window.speechSynthesis.speak(utterance);
    this.emit();
  }
  pause() {
    if (!this.supported) return;
    window.speechSynthesis.pause();
    this.paused = true;
    this.emit();
  }
  stop() {
    this.speakGeneration += 1;
    if (this.supported) window.speechSynthesis.cancel();
    this.playing = false;
    this.paused = false;
    this.emit();
  }
  setRate(rate: number) {
    this.rate = Math.min(2, Math.max(0.8, rate));
    this.emit();
    if (this.playing && !this.paused) this.speak();
  }
  move(offset: number) {
    if (!this.sentences.length) return;
    this.index = Math.min(
      Math.max(0, this.index + offset),
      this.sentences.length - 1,
    );
    if (this.playing && !this.paused) this.speak();
    else this.emit();
  }
  dispose() {
    this.stop();
    this.listeners.clear();
  }
}
