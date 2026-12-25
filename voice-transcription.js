'use strict';

const MAX_VOICE_BYTES = 10 * 1024 * 1024;
const MAX_VOICE_DURATION_MS = 5 * 60 * 1000;
const TRANSCRIPTION_URL = 'https://api.elevenlabs.io/v1/speech-to-text';
const TRANSCRIPTION_SETTINGS = {
  model_id: 'scribe_v3',
  // Leaves out filler words and false starts.
  no_verbatim: 'true',
  tag_audio_events: 'false',
  diarize: 'false',
  timestamps_granularity: 'none',
};
const FILE_EXTENSIONS = { 'audio/webm': 'webm', 'audio/mp4': 'm4a', 'audio/ogg': 'ogg' };

class VoiceError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function cleanTranscript(text) {
  return text.replace(/[\r\n\t\u2028\u2029]+/g, ' ')
    .replace(/[\x00-\x1f\x7f-\x9f]/g, '').trim();
}

// Returns the MIME type of a recording as browsers report it, or undefined for anything else.
function recordingType(contentType = '') {
  const type = contentType.toLowerCase();
  return /^audio\/(?:webm|mp4|ogg)(?:\s*;\s*codecs=(?:"[a-z0-9., -]+"|[a-z0-9.,-]+))?$/.test(type)
    ? type : undefined;
}

// ElevenLabs names the reason in `detail`. Only a short identifier is kept, so that the log never
// receives content of the request.
async function failureReason(response) {
  const { detail } = await response.json().catch(() => ({})) ?? {};
  const reason = detail?.status ?? detail?.code;
  return typeof reason === 'string' && /^\w{1,60}$/.test(reason) ? reason : 'unknown reason';
}

function failure(status, reason) {
  if (status === 402 || reason === 'quota_exceeded') {
    return new VoiceError(502, 'The ElevenLabs credits are used up.');
  }
  if (status === 401 || status === 403) return new VoiceError(502, 'ElevenLabs rejected the API key.');
  if (status === 429) return new VoiceError(429, 'ElevenLabs is busy. Try again later.');
  if ([400, 415, 422].includes(status)) {
    return new VoiceError(400, 'Audio could not be transcribed. Record again.');
  }
  return new VoiceError(502, 'ElevenLabs is unavailable. Try again later.');
}

function createTranscriptionService({ apiKey, fetchImpl = fetch, timeoutMs = 60000, log = console.error }) {
  const key = apiKey?.trim();

  async function transcribe({ audio, type, signal }) {
    const timeout = AbortSignal.timeout(timeoutMs);
    const body = new FormData();
    body.set('file', new Blob([audio], { type }), `recording.${FILE_EXTENSIONS[type.split(';')[0].trim()]}`);
    for (const [name, value] of Object.entries(TRANSCRIPTION_SETTINGS)) body.set(name, value);
    try {
      const response = await fetchImpl(TRANSCRIPTION_URL, {
        method: 'POST', headers: { 'xi-api-key': key }, body, signal: AbortSignal.any([signal, timeout]),
      });
      if (!response.ok) {
        const reason = await failureReason(response);
        log(`Voice transcription failed: ElevenLabs answered ${response.status} (${reason}).`);
        throw failure(response.status, reason);
      }
      const { text } = await response.json();
      if (typeof text !== 'string') throw new TypeError('the answer has no text');
      return cleanTranscript(text);
    } catch (error) {
      signal.throwIfAborted();
      if (error instanceof VoiceError) throw error;
      if (timeout.aborted) throw new VoiceError(504, 'Transcription timed out. Record again.');
      log(`Voice transcription failed: ${error.cause?.code ?? error.name}.`);
      throw failure();
    }
  }

  return { available: Boolean(key), transcribe };
}

module.exports = { MAX_VOICE_BYTES, MAX_VOICE_DURATION_MS, VoiceError, createTranscriptionService,
  recordingType };
