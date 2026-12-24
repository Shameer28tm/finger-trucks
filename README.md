# Finger Trucks: Hand-Tracked WebAR Monster Truck

A client-side web app that puts a yellow 3D monster truck into your camera view and lets you control it with hand gestures. Everything runs in the browser: [Three.js](https://threejs.org/) renders the truck and [MediaPipe Tasks Vision](https://ai.google.dev/edge/mediapipe/solutions/vision/hand_landmarker) `HandLandmarker` tracks your hand on the GPU. There is no server.

**Live:** https://shameer28tm.github.io/finger-trucks/

## Gestures

| Gesture | Action |
| --- | --- |
| 🤏 Pinch (thumb tip + index tip closer than 0.045) | Pick up and drag the truck along the surface. Let go past an edge and it falls. |
| ✋ Open palm (all five fingers out) | Accelerate forward |
| ↔ Move your hand left or right | Steer |
| ✊ Fist or any other pose | Brake |
| 🔄 Draw a circle with your index finger | Jump and do a 360° flip |

Driving off the edge of a table drops the truck under gravity onto the floor below. A downward `THREE.Raycaster` finds the surface under the truck.

## Two modes

**Camera mode** (every phone and desktop browser)
- Uses `getUserMedia` at 640×480. **Switch Camera** toggles between the front and back cameras, and the image is mirrored only for the front camera.
- The truck sits on a virtual table, with a floor 72 cm below it. The gyroscope (`DeviceOrientation`) keeps it fixed in place as you turn the phone.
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
