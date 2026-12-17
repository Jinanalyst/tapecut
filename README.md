# Tapecut

**A free, open source video editor that runs entirely in your browser.**
Record your screen with narration, trim it, add titles and export an MP4. There is nothing to install, no sign-up and no upload: your files never leave your device.

## Features

- **Record** your screen, your camera, or your screen with a camera bubble, with microphone narration and optional tab or system sound
- **Voiceover**: narrate over the timeline while it plays
- **Import** video, photos and audio (drag and drop works)
- **Timeline** with video, text and audio tracks: trim by dragging edges, split at the playhead, reorder clips, undo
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
- Recording uses `getDisplayMedia` and `getUserMedia`. Screen + camera mode composites both onto a canvas, driven by a Web Worker clock so it keeps drawing while you work in another window.

## Roadmap ideas

- Frame-accurate offline export with WebCodecs
- Transitions and fades
- Auto captions
- Saving projects locally (IndexedDB)

Issues and pull requests are welcome.

## License

[MIT](LICENSE)
