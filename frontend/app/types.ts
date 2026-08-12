export type BrowserWindowWithAudio = Window &
  typeof globalThis & {
    webkitAudioContext?: typeof AudioContext;
    // SpeechRecognition/webkitSpeechRecognition: type-only, used only by the
    // LEGACY browser Web Speech fallback path in frontend/app/page.tsx.
    SpeechRecognition?: new () => SpeechRecognition;
    webkitSpeechRecognition?: new () => SpeechRecognition;
  };

// Used only by the LEGACY browser Web Speech fallback path in
// frontend/app/page.tsx; kept so that archived code stays valid if restored.
export type SpeechRecognitionResultEvent = Event & {
  resultIndex?: number;
  results: {
    [index: number]: {
      isFinal?: boolean;
      [index: number]: {
        transcript: string;
      };
    };
    length: number;
  };
};

// Used only by the LEGACY browser Web Speech fallback path in
// frontend/app/page.tsx; kept so that archived code stays valid if restored.
export type SpeechRecognition = EventTarget & {
  continuous: boolean;
  lang: string;
  interimResults: boolean;
  maxAlternatives: number;
  onresult: ((event: SpeechRecognitionResultEvent) => void) | null;
  onerror: ((event?: Event) => void) | null;
  onend: (() => void) | null;
  start: () => void;
  stop: () => void;
  abort?: () => void;
};
