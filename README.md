# Finger Trucks: Hand-Tracked WebAR Monster Truck

A client-side web app that puts a yellow 3D monster truck into your camera view and lets you control it with hand gestures. Everything runs in the browser: [Three.js](https://threejs.org/) renders the truck and [MediaPipe Tasks Vision](https://ai.google.dev/edge/mediapipe/solutions/vision/hand_landmarker) `HandLandmarker` tracks your hand on the GPU. There is no server.

**Live:** https://shameer28tm.github.io/finger-trucks/

## How to use it

1. Tap **Open camera** (or **Start AR** on supported Android phones).
2. Point at your table and choose a size: **Small / Medium / Large**, or any value from 0.5× to 2.0× on the slider. The truck resizes as you change it.
3. Tap **Start**. The truck's position is fixed at that moment and hand tracking turns on. After that, turning the phone moves only your view, never the truck. Tap **Size** to go back and change it.

## Gestures

| Gesture | Action |
| --- | --- |
| ✋ Open palm (all five fingers out) | Drive forward at a steady speed |
| ↔ Hand outside the middle 30% of the screen | Steer left (x < 0.35) or right (x > 0.65). Inside that band the truck drives dead straight. |
| ✊ Closed fist | Stop immediately |
| 🤏 Pinch (thumb tip + index tip closer than 0.045) | Pick up and drag the truck along the surface. Let go past an edge and it falls. |
| 🔄 Draw a circle with your index finger | Jump and do a 360° flip |

Like a real car, the truck only turns while it is moving. Driving off the edge of a table drops it under gravity onto the floor below. A downward `THREE.Raycaster` finds the surface under the truck.

## Performance

- Hand detection runs at no more than 30 Hz on new camera frames (`requestVideoFrameCallback`, 480×360 input, GPU delegate), separately from the 60 FPS render loop.
- The render loop reuses its vectors and buffers, so there is no per-frame garbage collection.
- Rendering is capped at 2× pixel density. 3× screens cost far more GPU time for no visible difference.

## Two modes

**Camera mode** (every phone and desktop browser)
- Uses `getUserMedia` at 480×360. **Switch Camera** toggles between the front and back cameras, and the image is mirrored only for the front camera.
- The truck sits on a virtual table, with a floor 72 cm below it. The table, floor and truck have fixed world coordinates. The phone's orientation (`deviceorientation` alpha, beta and gamma) only rotates the Three.js camera around its fixed position.
- This tracks rotation only. Turning the phone keeps the truck in place, but walking around doesn't. Use AR mode for full position tracking.
- **Land / Reset Car** puts the table and truck back in front of wherever the phone is pointing.

**AR mode** (Android Chrome with ARCore)
- WebXR `immersive-ar` with hit-test lets you place the truck on a real table or floor, and it stays locked to that spot as you move.
- Point the phone around to scan surfaces. Scan the floor next to the table as well, so the truck has somewhere to land when it drives off the edge.
- Hand tracking in AR uses WebXR raw camera access (`camera-access`). If the browser doesn't provide the camera image, the app tells you, and you can still place the truck. Use camera mode for gestures.

## Files

| File | Purpose |
| --- | --- |
| `index.html`, `style.css`, `app.js` | The AR truck app |
| `logo.png` | Brand logo, shown top-right |
| `trace.html` | Earlier "trace the outline" Reel experience |
| `truck.html` | Standalone 3D truck demo |
| `main.py` | Desktop Python/OpenCV finger-drawing prototype |

## Run locally

Browsers only allow camera access on HTTPS or `localhost`:

```bash
python -m http.server 8000
# open http://localhost:8000
```

To test on a phone, use the GitHub Pages link, or an HTTPS tunnel such as `cloudflared tunnel --url http://localhost:8000`.

## Deployment

Every push to `main` runs `.github/workflows/deploy.yml`, which publishes the repository root to GitHub Pages using `actions/deploy-pages@v4`.

One-time setup: **Settings → Pages → Build and deployment → Source: GitHub Actions**.
