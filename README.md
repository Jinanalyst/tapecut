# Tapecut

**A free, open source video editor that runs entirely in your browser.**
Record your screen with narration, trim it, add titles and export an MP4. There is nothing to install, no sign-up and no upload: your files never leave your device.

## Features

- **Record** your screen, your camera, or your screen with a camera bubble, with microphone narration and optional tab or system sound
- **Go live** from the browser to Twitch, Restream (then on to YouTube, Instagram, Kick…), Cloudflare Stream or any WHIP server, with no OBS. Stream your screen, your camera, both, or your edited timeline, and save a copy to the timeline when you end
- **Cut silences** in one click: finds the pauses in your narration and removes them, with an automatic threshold, adjustable minimum pause and breathing room, and full undo
- **Autosave**: your project and media are kept in the browser (IndexedDB) and restored when you come back
- **Voiceover**: narrate over the timeline while it plays
- **Import** video, photos and audio (drag and drop works)
- **Timeline** with video, text and audio tracks: trim by dragging edges, split at the playhead, reorder clips, undo and redo
- **Text titles** with size, colour, position and a background box
- **Volume** per clip and per audio track, with waveforms
- **Output sizes**: match the first clip, 1080p, 720p, vertical 9:16, square 1:1
- **Export MP4** (H.264). Browsers that can't record MP4 export WebM instead

## Run it

Tapecut is a single `index.html` file with no build step and no server code.

```bash
git clone https://github.com/Jinanalyst/tapecut.git
cd tapecut
python3 -m http.server 8000   # then open http://localhost:8000
```

To put it online, upload `index.html` to any static host (GitHub Pages, Netlify, Cloudflare Pages, shared hosting).

Screen, camera and microphone recording need a **secure context**: serve the page over `https://` or from `localhost`. Opening the file directly from disk or inside a sandboxed iframe blocks them.

## Going live

Tapecut streams with **WHIP** (WebRTC-HTTP Ingestion Protocol, RFC 9725), the one live protocol a browser can send without a relay server. It sends H.264 video and Opus audio.

| Destination | What to enter |
|---|---|
| Twitch | Your stream key (Creator dashboard → Settings → Stream). The WHIP URL is filled in for you |
| YouTube, Instagram, Kick and others | These only accept RTMP, which browsers can't send. Stream to **Restream** over WHIP and let it forward to them. Enter Restream's WHIP URL and token |
| Cloudflare Stream | The live input's WebRTC publish URL |
| Your own server | Any WHIP endpoint: LiveKit, Janus, MediaMTX, OvenMediaEngine, Dolby Millicast… |

Stream keys are never stored. The chosen service and its URL are remembered in your browser's local storage.

## Browser support

| Browser | Edit | Record | Export |
|---|---|---|---|
| Chrome / Edge (desktop) | Yes | Screen, camera, mic | MP4 |
| Safari (desktop) | Yes | Screen, camera, mic | MP4 |
| Firefox | Yes | Screen, camera, mic | WebM |
| Mobile browsers | Yes | Camera and mic only | Varies |

## How it works

- The preview is a `<canvas>`. Clips, photos and titles are drawn onto it frame by frame.
- Audio is mixed with the Web Audio API.
- Export plays the timeline in real time and records the canvas and the audio mix with `MediaRecorder`. A 1-minute video takes about 1 minute to export, so keep the tab open and visible.
- Live streaming opens an `RTCPeerConnection`, prefers H.264, and POSTs the SDP offer to the WHIP URL. Ending the stream sends `DELETE` to the session URL.
- Cut silences decodes each clip's audio, measures loudness every 10 ms, and splits the clip around quiet runs. Titles and audio on other tracks are moved to stay in sync.
- Recording uses `getDisplayMedia` and `getUserMedia`. Screen + camera mode composites both onto a canvas, driven by a Web Worker clock so it keeps drawing while you work in another window.

## Roadmap ideas

- Frame-accurate offline export with WebCodecs
- Transitions and fades
- Auto captions
- Export presets for X, TikTok and Reels, and GIF export

Issues and pull requests are welcome.

## License

[MIT](LICENSE)
