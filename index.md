# Tapecut: free video editor in your browser

Tapecut is a free, open source video editor that runs entirely in your browser. Record your screen with narration, trim it, add titles and export an MP4. There is nothing to install, no sign-up and no upload: your files never leave your device.

Open the editor: https://tapecut.reframepost.net/

## Features

- **Record** your screen, your camera, or your screen with a camera bubble, with microphone narration and optional tab or system sound
- **Go live** from the browser to Twitch, Restream (and on to YouTube, Instagram, Kick), Cloudflare Stream or any WHIP server, with no OBS. Stream your screen, camera, both, or the edited timeline
- **Cut silences** in one click: finds the pauses in your narration and removes them, with an automatic threshold, adjustable minimum pause and breathing room, and full undo
- **Autosave**: your project and media are kept in the browser (IndexedDB) and restored when you come back
- **Clean microphone sound**: plug in any mic or phone earphones and Tapecut switches to it. Maximum (AI) noise removal (RNNoise plus the browser's suppressor) and an Enhance voice chain (EQ, gate, compressor, limiter), with a level meter and a 5-second test
- **Share** the finished video through the system share sheet or to X, LinkedIn and Reddit. Exports have no watermark
- **Motion**: Ken Burns zoom and pan on clips and photos, fades, and animated titles (fade, slide, pop, typewriter)
- **Voiceover**: narrate over the timeline while it plays
- **Import** video, photos and audio (drag and drop works)
- **Timeline** with video, text and audio tracks: trim by dragging edges, split at the playhead, reorder clips, undo and redo
- **Text titles** with size, colour, position and a background box
- **Volume** per clip and per audio track, with waveforms
- **Output sizes**: match the first clip, 1080p, 720p, vertical 9:16, square 1:1
- **Export MP4** (H.264). Browsers that can't record MP4 export WebM instead

## Keyboard shortcuts

- Space: play / pause
- S: split at playhead
- Delete: delete selected
- Ctrl+Z: undo
- Ctrl+Y or Ctrl+Shift+Z: redo
- Left / Right arrow: step 1 second

## Browser support

| Browser | Edit | Record | Export |
|---|---|---|---|
| Chrome / Edge (desktop) | Yes | Screen, camera, mic | MP4 |
| Safari (desktop) | Yes | Screen, camera, mic | MP4 |
| Firefox | Yes | Screen, camera, mic | WebM |
| Mobile browsers | Yes | Camera and mic only | Varies |

## Going live

Tapecut streams with WHIP (RFC 9725), sending H.264 video and Opus audio. Twitch takes your stream key directly. YouTube, Instagram and Kick only accept RTMP, so stream to Restream over WHIP and let it forward. Stream keys are never stored.

## About

- Made by Chain Labs: https://reframepost.net/about
- Contact: https://reframepost.net/contact or support@reframepost.site
- Terms: https://reframepost.net/terms
- Privacy: https://reframepost.net/privacy
- Source code (MIT license): https://github.com/Jinanalyst/tapecut
