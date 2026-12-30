<h1 align="center">
  <img src="docs/spectro-pro-icon.svg" width="88" height="88" alt=""><br>
  Spectro Pro
</h1>

<p align="center"><strong>See your voice in real time.</strong></p>

<p align="center">
  <a href="https://jeoitim.github.io/spectro-pro/">Open Spectro Pro</a> ·
  <strong>English</strong> · <a href="README.zh-CN.md">简体中文</a>
</p>

<p align="center">
  <a href="https://github.com/Jeoitim/spectro-pro/actions/workflows/deploy-pages.yml"><img src="https://github.com/Jeoitim/spectro-pro/actions/workflows/deploy-pages.yml/badge.svg" alt="Deploy GitHub Pages"></a>
</p>

![Spectro Pro showing the waveform, broadband spectrogram, playlist, and Acoustic overview panel](docs/spectro-pro.png)

_Pitch, formants, and intensity are overlaid on the spectrogram. The Acoustic overview panel shows the FFT spectrum, LPC envelope, and formant readings at the playhead._

Spectro Pro is a modern, real-time acoustic visualizer that runs in the browser. Building on [calebj0seph/spectro](https://github.com/calebj0seph/spectro)'s Web Audio capture, background FFT processing, and WebGL rendering, it adds real-time speech analysis and an interactive interface designed for inspecting spoken audio.

The current release is intended as a visual and teaching tool. It does not aim to replace Praat or provide research-grade measurements.

## Features

-   Live microphone input and local audio-file playback
-   Aligned waveform and spectrogram views with independent visibility and a resizable divider
-   Independent waveform and spectrogram themes, including Aurora and Praat palettes, plus light and dark interface modes
-   Broadband spectrogram with a 5 ms effective analysis window, F0, LPC formants, and intensity
-   Narrowband spectrogram with a 30 ms effective analysis window, harmonics, and acoustic tracks plotted against the shared frequency scale
-   YIN and window-corrected autocorrelation F0 algorithms
-   Reference dB SPL readings calculated using Praat's definition
-   Live F0, F1–F3, intensity readings, and session statistics
-   Mouse and touch inspection for time and frequency, zooming, history navigation, and themes
-   Mobile gestures: tap to move the playhead and retain crosshair readings, drag with one finger to select audio, and drag with two fingers to pan the view
-   Adjustable 15–60 FPS or uncapped rendering, 50%–200% internal render resolution, and an optional glass effect
-   Accurate, balanced, and smooth real-time analysis profiles; Space for play/pause and arrow keys for quick navigation
-   PNG export of the current spectrogram view
-   Fully local processing: audio never leaves the browser

## Spectrogram level reference

In **Settings → Spectrogram**, live input uses a fixed digital full-scale reference. Files and completed recordings default to the maximum pre-emphasized spectral amplitude in the visible time and frequency range. Choose **Fixed digital full scale (dBFS)** to keep the same reference while panning, zooming or comparing files.

Choose **Whole-recording spectral peak** to compare sections within one recording. The reference uses the strongest pre-emphasized frequency component in the displayed band over the entire recording. Time zoom and scrolling preserve it. For long files, open a section first. A background scan processes the full recording in blocks and caches a maximum per frequency bin. Changing the displayed band or pre-emphasis reuses that scan.

The fixed reference compensates for window gain and FFT padding. A full-scale sine centred on an FFT bin is the nominal 0 dBFS reference. Set display gain, pre-emphasis and compression to zero for level comparisons and use the same analysis settings. Windowing and frequency interpolation can reduce measured peaks. The colours describe spectral amplitude, not waveform RMS or calibrated sound pressure.

## Spectrum and formants

The F1, F2 and other track readings in Acoustic overview follow the main plot. A card shows “—” when its dot is hidden by the formant dynamic range, track count, frequency limits or layer visibility at the current time.

In **Acoustic overview**, expand **Spectrum & formants** below the formant cards. Drag the blue playhead handle on the plots or the time slider in the panel to inspect a file. Dragging pauses playback and clears the selection. Microphone input uses the latest complete analysis window.

- Toggle the FFT, LPC envelope and formant markers in the legend. Hover or tap to read frequency and relative level. Select a peak card to inspect its bandwidth.
- Zoom with the plus and minus buttons, pan with the slider, and click the frequency range to reset. The spectrum upper display limit follows the spectrogram setting (up to 20 kHz), capped by the available FFT bandwidth. With LPC enabled, the formant ceiling also limits the spectrum.
- The panel defaults to a 30 ms effective Gaussian window, order 10 Burg LPC, a 5500 Hz ceiling and pre-emphasis from 50 Hz. Changes only recompute the current frame. The original track cards use the global settings and cached frames, so readings can differ slightly.
- Both curves use the same resampled, pre-emphasized and windowed samples. The envelope and markers share one Burg fit, with gain estimated from the prediction residual. The highest level across both full-band curves is 0 dB. Use the plot to compare spectral shape. Absolute loudness across frames requires a separate level measurement.
- **Full scale (dBFS)** uses a fixed, coherent-window-corrected one-sided FFT peak amplitude reference; a bin-centred full-scale sinusoid reads 0 dBFS. By default it disables LPC and pre-emphasis, retaining the original bandwidth up to Nyquist. Both can be enabled separately in Analysis settings; enabling LPC limits bandwidth to the formant ceiling, and enabling pre-emphasis shows filtered levels. Compare frames with identical settings. This is not a noise power spectral density or calibrated SPL.
- The panel also displays unfiltered frame RMS (dBFS). Below −55 dBFS it warns that LPC formants may reflect noise; this heuristic is not proof of voicing or a measure of SNR.

## Recording quality check

While recording, the meter above the waveform shows RMS over the last 300 ms. The white line marks the highest peak over the last 1.5 seconds. Tap the meter to see Peak (300 ms) and Hold (1.5 s). The status turns yellow at −3 dBFS and red at a sample magnitude of 0.999. Display gain and zoom do not affect these measurements.

Use **Settings → Waveform → Show input meter** to hide the meter. In file mode, **Show waveform levels** independently controls Peak, RMS and clipping warnings for the visible range.

Click the **Spectro Pro** logo in the upper left and choose **Recording quality check**. Stop playback or recording, click **Start check**, and allow microphone access. After a three-second countdown, stay quiet for 10 seconds, hold /a/ for 5 seconds, increase your volume for 6 seconds, hold /s/ for 4 seconds, then alternate speech and pauses for 8 seconds. Audio stays in memory on your device. Cancelling or leaving the check releases the microphone.

The report includes background RMS, noise power spectrum, estimated SNR, peak level and clipping percentage. SNR compares vowel power after subtracting background power to the background power. Samples with absolute amplitude of at least 0.999 count as clipped. Mains peaks and signs of gating during pauses are estimates. Reported track settings can differ from the requested values. Hardware processing may remain active even when browser speech processing is off.

## Importing and expanding a selection

For a long recording, drag across the waveform or spectrogram and click **Expand**. The plot shows the current time limit and selection duration. Repeat for a smaller region if needed. **Back** restores the previous view and **All** shows the whole waveform.

At 48 kHz with a WebGL maximum texture size of at least 8192, the limits are 61 seconds in broadband mode and 180 seconds in narrowband mode. Hardware and custom windows can change the limit. Analysis keeps the original hop size and covers the visible region plus context at its edges. The decoded mono waveform still needs to fit in memory.

-   Integer PCM WAV at 16, 24 and 32 bits is read in blocks at the original sample rate (8–96 kHz), including extensible WAV with 24 valid bits in a 32-bit container.
-   M4A uses the browser first. AAC depends on browser support. The bundled [ALAC decoder](https://www.npmjs.com/package/@mgz-dev/alac) handles 16- and 24-bit mono and stereo Apple Lossless (8–96 kHz) when native decoding fails.
-   MP3, floating-point WAV, FLAC and other formats use the browser decoder, which may resample to the audio context rate. All decoding runs locally.

## Choosing a microphone

Click the arrow beside **Microphone** to choose an input or **Use browser default**. If device names are hidden, click **Allow access to list microphones** and grant access. Spectro Pro releases the microphone after listing devices. Click the main button to start recording.

Your selection is saved in this browser and also applies to the recording quality check. Stop recording before switching inputs. If Spectro Pro detects a disconnection, it stops recording and keeps the captured audio in the playlist. If your chosen microphone is unavailable, reconnect it or select another device.

## Broadband and narrowband modes

The mode parameters follow the Praat documentation:

-   **Broadband** uses a 5 ms effective window, corresponding to roughly 260 Hz bandwidth. Its higher time resolution is useful for inspecting syllable boundaries and formant movement.
-   **Narrowband** uses a 30 ms effective window, corresponding to roughly 43 Hz bandwidth. Its higher frequency resolution is useful for inspecting harmonics. In this mode, F0 uses the spectrogram frequency scale so its position can be checked directly against the first harmonic.

The actual FFT uses the smallest power of two that can contain the effective window and zero-pads the remaining samples. Gaussian is the default window; Rectangular, Hamming, Bartlett, Welch, Hanning, and custom window lengths are also available.

## About dB SPL

Praat defines sound intensity as:

```text
10 log10(mean(p²) / (2×10⁻⁵ Pa)²)
```

Browser microphones provide normalized samples without a universal physical calibration. Spectro Pro follows Praat Sound's calculation convention and treats a sample value of `1.0` as `1 Pa`. The internal conversion therefore follows the same formula, but absolute dB SPL values should be treated as relative references unless the microphone has been calibrated against a sound-level meter.

## Development

Use **Node.js 24**, which matches local validation and GitHub Actions.

```bash
npm ci
npm start
```

The development server is available at `http://localhost:9000`.

Run type checking and a production build with:

```bash
npm run type-check
npm run build
```

## Deployment

All analysis, playback, and WebGL rendering happen in the browser. There is no backend, database, or server runtime dependency. The production build is written to `dist` with relative asset paths, so it can be hosted at a domain root or under a path such as GitHub Pages' `/spectro-pro/`. Microphone access requires HTTPS, which the platforms below provide.

| Platform | Fit | Recommended use | Build configuration |
| --- | --- | --- | --- |
| GitHub Pages | Excellent | Public demo integrated with the repository and Actions | The included Action installs, checks, tests, builds, and publishes `dist` |
| Cloudflare Pages | Excellent | Custom domains, preview deployments, and global static delivery | Build: `npm run build`; output: `dist`; Node.js: `24` |
| EdgeOne Pages | Good | An additional Pages/CDN deployment option | Preset: Custom; build: `npm run build`; output: `dist`; Node.js: `24` |

### GitHub Pages

The repository includes [`.github/workflows/deploy-pages.yml`](.github/workflows/deploy-pages.yml). Every push to `master` runs type checking, synthetic acoustic tests, and a production build before publishing `dist`. The workflow can also be started manually from Actions.

For first-time setup, choose **GitHub Actions** under **Settings → Pages → Build and deployment → Source**. The site is normally published at:

```text
https://jeoitim.github.io/spectro-pro/
```

### Cloudflare Pages

Import the repository from **Workers & Pages** in the Cloudflare dashboard and use:

```text
Production branch: master
Framework preset: None
Build command: npm run build
Build output directory: dist
Root directory: /
Node.js version: 24
```

The project does not use client-side routing, Pages Functions, or environment variables, so no additional rewrites are required. Cloudflare Pages can publish `master` to production and create previews for other branches and pull requests.

### EdgeOne Pages

Import the GitHub repository into EdgeOne Pages, enable Auto Deploy, and use:

```text
Production branch: master
Framework preset: Custom
Install command: npm ci
Build command: npm run build
Output directory: dist
Root directory: /
Node.js version: 24
```

Do not use the React preset's default `build` output directory. Spectro Pro uses a custom Webpack configuration and writes its artifacts to `dist`. There are currently no client-side routes, so a catch-all fallback is unnecessary.

## Analysis notes

For the complete pipeline, formulas, parameters, rendering path, limitations, and source locations, see the [full algorithm guide](docs/algorithm.en.md).

-   **Spectrogram:** selectable analysis windows, zero-padded FFT, Web Worker processing, and WebGL rendering; Gaussian is the default window.
-   **F0:** input is locally DC-corrected and downsampled through a low-pass FIR anti-aliasing filter. YIN uses a difference function, cumulative mean normalization, and parabolic interpolation. Autocorrelation mode uses a Hanning window, corrects edge decay using the window's own autocorrelation, interpolates candidate peaks, and applies a slight preference toward higher candidates. The default voiced range is 75–500 Hz, with a configurable periodicity threshold for voiced/unvoiced decisions.
-   **Real-time acoustic layers:** recording analysis retains the formant half-window delay required by the centered Gaussian window, about 25 ms by default. Spectrogram texture, F0/intensity, and formant results have separate caches, so parameter changes update only the affected layers.
-   **Rendering:** WebGL drawing pauses when the view is static. Real-time frame rate and internal resolution can be reduced, and the glass effect disabled, to lower GPU use.
-   **Live calculation switches:** hiding F0, formants, or intensity also skips that analysis chain in the Worker. Formant processing includes resampling, Burg LPC, and matrix root solving, so disabling it typically saves the most processing time.
-   **Real-time precision:** Balanced computes F0 at half resolution and formants at quarter resolution. Smooth additionally computes F0 every other batch and formants every fourth batch, at quarter and eighth resolution respectively, reusing recent values between updates. Per-frame formulas, spectrogram refresh frequency, and offline precision remain unchanged.
-   **Formants:** the full sound is resampled to `2 × formant ceiling` using Praat-style FFT anti-aliasing and depth-50 sinc interpolation, followed by whole-sound 50 Hz pre-emphasis. Centered frames use a 25 ms effective Gaussian window, Childers Burg LPC, companion-matrix eigenvalue roots, and Newton residual verification. Defaults are 10 poles and five formants, with bandwidth and frame-intensity values retained.
-   **Intensity:** the window mean pressure is removed first. Mean-square pressure is then weighted by a centered Kaiser-20 window with physical duration `6.4 / pitchFloor` and effective duration `3.2 / pitchFloor`, then converted relative to `2×10⁻⁵ Pa`. Silence follows Praat semantics at −300 dB.
-   **Intensity statistics:** averages are calculated in the energy domain and converted back to dB.

These real-time estimates prioritize responsiveness and visual feedback. For publications, clinical work, or other precision measurements, use calibrated hardware and verify results with Praat or another professional analysis tool.

`npm test` checks YIN and corrected autocorrelation across 80–440 Hz, low-amplitude signals, missing fundamentals, and high-frequency interference. It also verifies Kaiser intensity, mean removal, and the silence floor, and compares five formants against continuous-frame references generated by official Praat 6.6.30 for 11 kHz and 48 kHz inputs.

## Credits and license

Spectro Pro is forked from Caleb Joseph's [Spectro](https://github.com/calebj0seph/spectro) and retains its Git history and MIT license. Its acoustic terminology and algorithm notes also reference the official [Praat](https://www.fon.hum.uva.nl/praat/) manual; thanks to the Praat project and its contributors for documenting speech-analysis methods so clearly. Spectro Pro and Praat are independent projects. This project continues to be released under the [MIT License](LICENSE).

## Documentation

-   [Building Spectro: the author's original](docs/making-of.md)
-   [Building Spectro Pro: development story](docs/building-spectro-pro.en.md)
-   [Visualization and acoustic analysis algorithms](docs/algorithm.en.md)
