/* Analyser - reverse audio
   Turns a decoded AudioBuffer back to front. The file is already decoded by the
   audio module, so reversing is just flipping each channel's samples; the result
   is re-encoded as a WAV (reusing the AVI module's PCM-WAV encoder) so it can be
   handed straight back to the analyser as a normal file, played in an <audio>
   element, or downloaded. Video reverse is handled separately in video.js (it
   needs FFmpeg to re-encode the picture).

   The caller is the spectrogram panel's Reverse button (audio.js), which feeds
   the reversed WAV to window._anrHandleFile for a full fresh analysis. */
import { encodeWav } from './video-avi.js';
// Reverse every channel of an AudioBuffer and return the result as a WAV Blob.
export function reverseAudioBufferToWav(audioBuffer) {
    return encodeWav({
        numberOfChannels: audioBuffer.numberOfChannels,
        sampleRate: audioBuffer.sampleRate,
        length: audioBuffer.length,
        getChannelData: (c) => audioBuffer.getChannelData(c).slice().reverse(),
    });
}
//# sourceMappingURL=media-reverse.js.map