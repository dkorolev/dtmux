// Speech to text with the browser's own recognition, for a text field. It only
// ever adds text: nothing is started, previewed or sent by itself. dtmux never
// has the audio. If the browser can recognize speech on this computer with what
// is installed, that is used. Otherwise its provider may get the audio, which
// has to be allowed each time. Nothing is ever downloaded for it.
const MAC = 'You can still use the Dictation of your Mac: put the cursor in the field and choose Edit > Start Dictation.';
export const CLOUD_NOTICE = 'This browser has no speech recognition installed for your language. If you go on, it may send what the microphone hears to its speech provider, such as Google or Apple, until you stop.';
const PROBLEMS = {
  'not-allowed': 'The browser does not allow the microphone or speech recognition here.',
  'service-not-allowed': 'The browser does not allow speech recognition here.',
  'audio-capture': 'No microphone was found.',
  'no-speech': 'No speech was heard.',
  network: 'The browser could not reach its speech provider.',
  'language-not-supported': 'The browser does not recognize speech in this language.',
};
const LAST_WORDS_MS = 4000; // after Stop, for the end of the sentence

export const speechOf = (w = globalThis) => w.SpeechRecognition ?? w.webkitSpeechRecognition ?? null;

// `onText(words)`: said and settled. `onState(state, detail)`: 'idle' (detail: a
// problem, or ''), 'checking', 'asking', 'listening' (detail: what is being
// heard), 'stopping'.
export function makeDictation({ Recognition, lang, onText, onState, later = setTimeout, cancel = clearTimeout }) {
  let run = null; // the present one; events of any other are late
  let state = 'idle';
  const go = (next, detail = '') => onState((state = next), detail);

  function end(problem = '') {
    if (!run) return;
    const { rec, timer } = run;
    run = null;
    cancel(timer);
    try {
      rec?.abort();
    } catch {}
    go('idle', problem);
  }
  const fail = (code) => end(code === 'aborted' ? '' : `${PROBLEMS[code] ?? 'Speech recognition did not work.'} ${MAC}`);

  function listen(mine, local) {
    let rec;
    try {
      rec = mine.rec = new Recognition();
      Object.assign(rec, { lang, continuous: true, interimResults: true });
      // Set on a browser that does not know it, it would change nothing.
      if (local) rec.processLocally = true;
      const on = (name, fn) => (rec[name] = (e) => run === mine && fn(e));
      on('onresult', (e) => {
        let heard = '';
        for (let i = e.resultIndex; i < e.results.length; i++) {
          const words = e.results[i][0].transcript;
          if (e.results[i].isFinal) onText(words.trim());
          else heard += words;
        }
        if (run === mine) go(state, heard.trim());
      });
      on('onerror', (e) => fail(e.error));
      on('onend', () => end());
      rec.start();
    } catch {
      return fail('');
    }
    go('listening');
  }

  async function start() {
    if (run) return;
    const mine = (run = { rec: null, timer: null });
    go('checking');
    let local = false;
    try {
      // It may answer that a model could be downloaded: that is no yes.
      local = 'processLocally' in new Recognition() && (await Recognition.available({ langs: [lang], processLocally: true })) === 'available';
    } catch {}
    if (run !== mine) return;
    if (local) listen(mine, true);
    else go('asking', CLOUD_NOTICE);
  }
  return {
    start,
    // For this once, until it stops.
    allow() {
      if (state !== 'asking') return;
      listen(run, false);
    },
    // Hears no more, but still writes down what was said.
    stop() {
      if (state !== 'listening') return end();
      const mine = run;
      go('stopping');
      mine.timer = later(() => run === mine && end(), LAST_WORDS_MS);
      try {
        mine.rec.stop();
      } catch {
        end();
      }
    },
    // Drops everything at once: whatever comes later is ignored.
    abort: () => end(),
    state: () => state,
  };
}
