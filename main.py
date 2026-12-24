"""Finger-drawing with the index fingertip, then launch the monster truck.

Controls:
    c      clear the drawing canvas
    Space  open truck.html in the default web browser
    q      quit
"""
import time
import urllib.request
import webbrowser
from pathlib import Path

import cv2
import mediapipe as mp
import numpy as np

HERE = Path(__file__).resolve().parent
TRUCK_HTML = HERE / "truck.html"
MODEL_PATH = HERE / "hand_landmarker.task"
MODEL_URL = (
    "https://storage.googleapis.com/mediapipe-models/hand_landmarker/"
    "hand_landmarker/float16/latest/hand_landmarker.task"
)

INDEX_TIP = 8
YELLOW = (0, 255, 255)        # BGR
CORE = (200, 255, 255)        # near-white yellow for the bright core
LINE_THICKNESS = 6
MIN_MOVE_PX = 3               # ignore jitter smaller than this
SMOOTHING = 0.5               # 0 = no smoothing, closer to 1 = smoother


class HandTracker:
    """Returns the index fingertip (x, y) in pixels, or None.

    Uses the classic mp.solutions.hands API when available; newer MediaPipe
    releases only ship the Tasks API, so fall back to HandLandmarker there.
    """

    def __init__(self):
        if hasattr(mp, "solutions"):
            self.mode = "solutions"
            self.hands = mp.solutions.hands.Hands(
                max_num_hands=1,
                min_detection_confidence=0.6,
                min_tracking_confidence=0.5,
            )
        else:
            from mediapipe.tasks.python import BaseOptions, vision

            if not MODEL_PATH.exists():
                print("Downloading hand landmarker model...")
                urllib.request.urlretrieve(MODEL_URL, MODEL_PATH)
            self.mode = "tasks"
            self.hands = vision.HandLandmarker.create_from_options(
                vision.HandLandmarkerOptions(
                    base_options=BaseOptions(model_asset_path=str(MODEL_PATH)),
                    running_mode=vision.RunningMode.VIDEO,
                    num_hands=1,  # equivalent of max_num_hands=1
                    min_hand_detection_confidence=0.6,
                    min_tracking_confidence=0.5,
                )
            )
            self.t0 = time.monotonic()

    def index_tip(self, frame_bgr):
        h, w = frame_bgr.shape[:2]
        rgb = cv2.cvtColor(frame_bgr, cv2.COLOR_BGR2RGB)
        if self.mode == "solutions":
            res = self.hands.process(rgb)
            if not res.multi_hand_landmarks:
                return None
            lm = res.multi_hand_landmarks[0].landmark[INDEX_TIP]
        else:
            image = mp.Image(image_format=mp.ImageFormat.SRGB, data=rgb)
            ts = int((time.monotonic() - self.t0) * 1000)
            res = self.hands.detect_for_video(image, ts)
            if not res.hand_landmarks:
                return None
            lm = res.hand_landmarks[0][INDEX_TIP]
        return int(lm.x * w), int(lm.y * h)

    def close(self):
        self.hands.close()


def render_glow(frame, canvas):
    """Composite the canvas onto the frame with a soft yellow glow."""
    glow = cv2.GaussianBlur(canvas, (0, 0), sigmaX=12)
    out = cv2.add(frame, cv2.add(glow, glow))           # wide halo
    out = cv2.add(out, cv2.GaussianBlur(canvas, (0, 0), sigmaX=3))  # inner glow
    mask = cv2.cvtColor(canvas, cv2.COLOR_BGR2GRAY) > 0
    out[mask] = CORE                                     # bright core
    return out


def main():
    cap = cv2.VideoCapture(0)
    if not cap.isOpened():
        raise SystemExit("Could not open webcam.")

    tracker = HandTracker()
    canvas = None
    prev = None       # last drawn point
    smooth = None     # smoothed fingertip position

    try:
        while True:
            ok, frame = cap.read()
            if not ok:
                break
            frame = cv2.flip(frame, 1)
            if canvas is None:
                canvas = np.zeros_like(frame)

            tip = tracker.index_tip(frame)
            if tip is None:
                prev = smooth = None
            else:
                if smooth is None:
                    smooth = np.array(tip, dtype=float)
                else:
                    smooth = SMOOTHING * smooth + (1 - SMOOTHING) * np.array(tip)
                point = tuple(int(v) for v in smooth)

                if prev is None:
                    prev = point
                elif np.hypot(point[0] - prev[0], point[1] - prev[1]) >= MIN_MOVE_PX:
                    cv2.line(canvas, prev, point, YELLOW, LINE_THICKNESS, cv2.LINE_AA)
                    prev = point

            out = render_glow(frame, canvas)
            if tip is not None:
                cv2.circle(out, point, 10, YELLOW, 2, cv2.LINE_AA)

            cv2.putText(out, "c: clear   Space: launch truck   q: quit", (10, 28),
                        cv2.FONT_HERSHEY_SIMPLEX, 0.7, (255, 255, 255), 2, cv2.LINE_AA)
            cv2.imshow("Finger Truck", out)

            key = cv2.waitKey(1) & 0xFF
            if key == ord("q"):
                break
            if key == ord("c"):
                canvas[:] = 0
                prev = None
            elif key == ord(" "):
                if TRUCK_HTML.exists():
                    webbrowser.open(TRUCK_HTML.as_uri())
                else:
                    print(f"Not found: {TRUCK_HTML}")
    finally:
        tracker.close()
        cap.release()
        cv2.destroyAllWindows()


if __name__ == "__main__":
    main()
