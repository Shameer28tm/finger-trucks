import * as THREE from 'three';

// =====================================================================
// Config
// =====================================================================
const MP_BASE = 'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14';
const HAND_MODEL = 'https://storage.googleapis.com/mediapipe-models/hand_landmarker/hand_landmarker/float16/1/hand_landmarker.task';

const CFG = {
  pinchOn: 0.045,          // thumb tip <-> index tip (normalized) to start a pinch
  pinchOff: 0.06,          // hysteresis so the pinch doesn't flicker
  maxSpeed: 0.3,           // m/s (toy-car scale)
  accel: 2.5, brake: 4.5,  // lerp rates
  turnRate: 2.2,           // rad/s at full lock
  gravity: 9.8,
  flipV0: 2.4,             // launch velocity for the flip (m/s)
  circleFrames: 25,
  carScale: 0.065,         // model units -> metres (~36 cm long)
  camHeight: 0.4,          // virtual-table mode: phone height above the table
  tableDist: 0.6,
  tableSize: [1.2, 0.9],
  floorDrop: 0.72,         // table height above the floor
  patchSize: 0.1,          // AR surface map cell size (m)
  maxPatches: 1500,
};

const $ = id => document.getElementById(id);
const video = $('video'), canvas = $('scene'), cursorEl = $('cursor');
const lerp = THREE.MathUtils.lerp;
const damp = (rate, dt) => 1 - Math.exp(-rate * dt);   // frame-rate independent lerp factor

let W = innerWidth, H = innerHeight;
let mode = 'idle';                 // 'idle' | 'camera' | 'ar'
const isTouch = matchMedia('(pointer: coarse)').matches;
let facing = isTouch ? 'environment' : 'user';
let mirrored = false;

// =====================================================================
// Renderer + scene
// =====================================================================
const renderer = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: true, powerPreference: 'high-performance' });
renderer.setPixelRatio(window.devicePixelRatio);     // native resolution
renderer.setSize(W, H, false);
renderer.setClearColor(0x000000, 0);

const scene = new THREE.Scene();
const camera = new THREE.PerspectiveCamera(60, W / H, 0.01, 60);
camera.position.set(0, CFG.camHeight, 0);
scene.add(camera);

// Match a phone camera: ~60° across the narrow side of the screen (portrait or landscape)
function fitCamera() {
  const aspect = W / H;
  const narrow = THREE.MathUtils.degToRad(60);
  camera.fov = THREE.MathUtils.radToDeg(aspect < 1 ? 2 * Math.atan(Math.tan(narrow / 2) / aspect) : narrow);
  camera.aspect = aspect;
  camera.updateProjectionMatrix();
}
fitCamera();

scene.add(new THREE.HemisphereLight(0xffffff, 0x3a3a3a, 2.2));
const sun = new THREE.DirectionalLight(0xffffff, 2.3);
sun.position.set(0.6, 1.2, 0.4);
scene.add(sun);

// ---------------------------------------------------------------------
// Surfaces the car can stand on (downward-raycast targets)
//   camera mode: a virtual table + floor placed in front of the phone
//   AR mode:     a map of small patches built from WebXR hit-test results
// ---------------------------------------------------------------------
const surfaceMat = new THREE.MeshBasicMaterial({ visible: false, side: THREE.DoubleSide });

const virtualSurfaces = new THREE.Group();
const table = new THREE.Mesh(new THREE.PlaneGeometry(...CFG.tableSize).rotateX(-Math.PI / 2), surfaceMat);
const floor = new THREE.Mesh(new THREE.PlaneGeometry(12, 12).rotateX(-Math.PI / 2), surfaceMat);
virtualSurfaces.add(table, floor);
{ // faint outline so you can see where the table edge is
  const [w, d] = CFG.tableSize;
  const pts = [[-w / 2, -d / 2], [w / 2, -d / 2], [w / 2, d / 2], [-w / 2, d / 2]].map(([x, z]) => new THREE.Vector3(x, 0.001, z));
  const edge = new THREE.LineLoop(new THREE.BufferGeometry().setFromPoints(pts),
    new THREE.LineBasicMaterial({ color: 0x9fefff, transparent: true, opacity: 0.45 }));
  table.add(edge);   // child: non-recursive raycasts ignore it
}
scene.add(virtualSurfaces);

const arPatches = new THREE.Group();
const patchGeo = new THREE.PlaneGeometry(CFG.patchSize, CFG.patchSize).rotateX(-Math.PI / 2);
const patchIndex = new Map();
scene.add(arPatches);

const surfaceList = () => (mode === 'ar' ? arPatches.children : virtualSurfaces.children);

// AR placement reticle
const reticle = new THREE.Mesh(
  new THREE.RingGeometry(0.06, 0.08, 40).rotateX(-Math.PI / 2),
  new THREE.MeshBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0.85 })
);
reticle.matrixAutoUpdate = false;
reticle.visible = false;
scene.add(reticle);

// =====================================================================
// The truck: car (position + yaw) -> pivot (flip) -> model
// =====================================================================
const WHEEL_R = 1.1, WHEEL_W = 0.9, AXLE_X = 1.9, TRACK_Z = 1.55;
const PIVOT_H = 2.0 * CFG.carScale;   // flip around the body's centre

function buildModel() {
  const M = (color, o = {}) => new THREE.MeshStandardMaterial({ color, ...o });
  const yellow = M(0xffc914, { metalness: 0.3, roughness: 0.4 });
  const dark = M(0x222222, { roughness: 0.6 });
  const rubber = M(0x111111, { roughness: 0.9 });
  const chrome = M(0xdddddd, { metalness: 0.9, roughness: 0.25 });
  const glass = M(0x6fa8dc, { metalness: 0.2, roughness: 0.1, transparent: true, opacity: 0.75 });
  const lamp = M(0xffffee, { emissive: 0xffffaa, emissiveIntensity: 1.5 });

  const box = (w, h, d, mat, x, y, z) => {
    const m = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), mat);
    m.position.set(x, y, z);
    return m;
  };
  const cyl = (r1, r2, h, seg, mat) => new THREE.Mesh(new THREE.CylinderGeometry(r1, r2, h, seg), mat);

  const model = new THREE.Group();
  const body = new THREE.Group();
  model.add(body);

  model.add(box(5.2, 0.3, 1.2, dark, 0, WHEEL_R + 0.2, 0));
  for (const x of [-AXLE_X, AXLE_X]) {
    const axle = cyl(0.12, 0.12, TRACK_Z * 2, 12, dark);
    axle.rotation.x = Math.PI / 2;
    axle.position.set(x, WHEEL_R, 0);
    model.add(axle);
  }

  const B = WHEEL_R + 0.9;
  body.add(box(5.0, 0.9, 2.4, yellow, 0, B, 0));
  body.add(box(1.6, 0.35, 2.3, yellow, 1.6, B + 0.6, 0));
  body.add(box(1.9, 1.2, 2.2, yellow, -0.3, B + 1.05, 0));
  body.add(box(0.05, 0.8, 1.9, glass, 0.66, B + 1.15, 0));
  body.add(box(1.4, 0.7, 0.05, glass, -0.3, B + 1.15, 1.11));
  body.add(box(1.4, 0.7, 0.05, glass, -0.3, B + 1.15, -1.11));
  body.add(box(0.3, 0.35, 2.6, chrome, 2.6, B - 0.25, 0));
  body.add(box(0.3, 0.35, 2.6, chrome, -2.6, B - 0.25, 0));
  body.add(box(1.7, 0.15, 0.35, dark, -0.3, B + 1.72, 0));
  for (const z of [-0.45, -0.15, 0.15, 0.45]) body.add(box(0.1, 0.15, 0.2, lamp, 0.6, B + 1.72, z));
  for (const z of [0.8, -0.8]) body.add(box(0.08, 0.25, 0.45, lamp, 2.51, B + 0.1, z));
  for (const z of [0.75, -0.75]) {
    const pipe = cyl(0.09, 0.09, 1.1, 12, chrome);
    pipe.position.set(-1.35, B + 1.1, z);
    body.add(pipe);
  }

  const wheels = [];
  for (const [x, z] of [[AXLE_X, TRACK_Z], [AXLE_X, -TRACK_Z], [-AXLE_X, TRACK_Z], [-AXLE_X, -TRACK_Z]]) {
    const w = new THREE.Group();
    const tire = cyl(WHEEL_R, WHEEL_R, WHEEL_W, 32, rubber);
    tire.rotation.x = Math.PI / 2;
    w.add(tire);
    for (let i = 0; i < 16; i++) {
      const a = i / 16 * Math.PI * 2;
      const lug = box(0.22, 0.12, WHEEL_W + 0.02, rubber, Math.cos(a) * WHEEL_R, Math.sin(a) * WHEEL_R, 0);
      lug.rotation.z = a + Math.PI / 2;
      w.add(lug);
    }
    for (const side of [1, -1]) {
      const hub = cyl(0.5, 0.5, 0.08, 24, chrome);
      hub.rotation.x = Math.PI / 2;
      hub.position.z = side * (WHEEL_W / 2 + 0.03);
      w.add(hub);
      const cap = cyl(0.18, 0.22, 0.12, 16, chrome);
      cap.rotation.x = Math.PI / 2;
      cap.position.z = side * (WHEEL_W / 2 + 0.1);
      w.add(cap);
      for (let i = 0; i < 5; i++) {
        const spoke = box(0.7, 0.1, 0.06, dark, 0, 0, side * (WHEEL_W / 2 + 0.08));
        spoke.geometry.translate(0.2, 0, 0);
        spoke.rotation.z = i / 5 * Math.PI * 2;
        w.add(spoke);
      }
    }
    w.position.set(x, WHEEL_R, z);
    model.add(w);
    wheels.push(w);
  }
  return { model, body, wheels };
}

const { model, body, wheels } = buildModel();
model.scale.setScalar(CFG.carScale);
model.rotation.y = -Math.PI / 2;     // model faces +X; the car drives along +Z (translateZ)
model.position.y = -PIVOT_H;
const pivot = new THREE.Group();
pivot.position.y = PIVOT_H;
pivot.add(model);
const car = new THREE.Group();
car.add(pivot);
car.visible = false;
scene.add(car);

// Soft blob shadow that stays on the ground while the car is in the air
const shadow = (() => {
  const c = document.createElement('canvas');
  c.width = c.height = 128;
  const g = c.getContext('2d');
  const grd = g.createRadialGradient(64, 64, 0, 64, 64, 64);
  grd.addColorStop(0, 'rgba(0,0,0,0.55)');
  grd.addColorStop(1, 'rgba(0,0,0,0)');
  g.fillStyle = grd;
  g.fillRect(0, 0, 128, 128);
  const m = new THREE.Mesh(new THREE.PlaneGeometry(8.4 * CFG.carScale, 5.2 * CFG.carScale).rotateX(-Math.PI / 2),
    new THREE.MeshBasicMaterial({ map: new THREE.CanvasTexture(c), transparent: true, depthWrite: false }));
  m.renderOrder = -1;
  m.visible = false;
  scene.add(m);
  return m;
})();

// =====================================================================
// Car state + physics
// =====================================================================
const st = {
  placed: false, speed: 0, steer: 0, vy: 0, airborne: false,
  flipping: false, flipT: 0, flipDur: 1, grabbed: false, grabPlaneY: 0,
  grabOffset: new THREE.Vector3(), groundY: 0, home: null, t: 0,
  susp: 0, suspV: 0,
};

const rayDown = new THREE.Raycaster();
const DOWN = new THREE.Vector3(0, -1, 0);
const tmpV = new THREE.Vector3();

// Highest surface directly below the car (a little above its base so it can mount small steps)
function groundBelow() {
  rayDown.set(tmpV.copy(car.position).setY(car.position.y + 0.03), DOWN);
  rayDown.far = 30;
  const hits = rayDown.intersectObjects(surfaceList(), false);
  return hits.length ? hits[0].point.y : null;
}

function placeCar(pos, yaw) {
  car.position.copy(pos);
  car.rotation.set(0, yaw, 0);
  pivot.rotation.set(0, 0, 0);
  Object.assign(st, { placed: true, speed: 0, steer: 0, vy: 0, airborne: false, flipping: false, grabbed: false, groundY: pos.y, susp: 0, suspV: 0 });
  st.home = { pos: pos.clone(), yaw };
  car.visible = shadow.visible = true;
}

// Heading that points the car away from the camera
function cameraYaw(cam) {
  const f = new THREE.Vector3();
  cam.getWorldDirection(f);
  f.y = 0;
  if (f.lengthSq() < 1e-4) f.set(0, 0, -1);
  f.normalize();
  return { f, yaw: Math.atan2(f.x, f.z) };
}

function startFlip() {
  st.airborne = true;
  st.flipping = true;
  st.vy = CFG.flipV0;
  st.flipT = 0;
  st.flipDur = 2 * CFG.flipV0 / CFG.gravity;
}

const ease = x => x * x * (3 - 2 * x);

function updateCar(dt) {
  if (!st.placed) return;
  st.t += dt;

  // --- inputs (smoothed) ---
  const driving = hand.present && hand.gesture === 'drive';
  const targetSpeed = driving ? CFG.maxSpeed : 0;
  st.speed = lerp(st.speed, targetSpeed, damp(targetSpeed > st.speed ? CFG.accel : CFG.brake, dt));
  st.steer = lerp(st.steer, hand.present && !hand.pinch ? hand.steer : 0, damp(8, dt));

  // --- pinch: hold & drag along the surface plane ---
  if (hand.pinch && hand.present && !st.airborne) {
    const hit = screenToPlane(hand.pinchPt, st.grabbed ? st.grabPlaneY : st.groundY);
    if (hit) {
      if (!st.grabbed) {
        st.grabbed = true;
        st.grabPlaneY = st.groundY;
        st.grabOffset.copy(car.position).sub(hit).setY(0);
      }
      const k = damp(12, dt);
      car.position.x = lerp(car.position.x, hit.x + st.grabOffset.x, k);
      car.position.z = lerp(car.position.z, hit.z + st.grabOffset.z, k);
      car.position.y = lerp(car.position.y, st.grabPlaneY + 0.03, k);
      st.speed = 0;
    }
  } else if (st.grabbed) {
    st.grabbed = false;            // released: let gravity decide where it lands
    st.airborne = true;
    st.vy = 0;
  }

  if (!st.grabbed) {
    // --- steering + forward drive ---
    const speedFrac = st.speed / CFG.maxSpeed;
    car.rotation.y -= st.steer * CFG.turnRate * dt * (0.25 + 0.75 * speedFrac);
    car.translateZ(st.speed * dt);
    for (const w of wheels) w.rotation.z -= (st.speed * dt) / (WHEEL_R * CFG.carScale);

    // --- ground / gravity (downward raycast) ---
    const g = groundBelow();
    if (g === null) {
      // Camera mode: off every surface -> keep falling. AR: unscanned area -> hold height.
      if (mode !== 'ar' && !st.airborne) { st.airborne = true; st.vy = 0; }
    } else if (!st.airborne && car.position.y - g > 0.01) {
      st.airborne = true;          // drove off an edge
      st.vy = 0;
    }

    if (st.airborne) {
      st.vy -= CFG.gravity * dt;
      car.position.y += st.vy * dt;

      if (st.flipping) {
        st.flipT += dt;
        pivot.rotation.x = -Math.PI * 2 * ease(Math.min(st.flipT / st.flipDur, 1));   // backflip
      } else {
        pivot.rotation.x = lerp(pivot.rotation.x, THREE.MathUtils.clamp(-st.vy * 0.12, 0, 0.5), damp(6, dt)); // nose dips
      }

      const floorY = g ?? (mode === 'ar' ? st.groundY : -Infinity);
      if (car.position.y <= floorY && st.vy < 0) {
        car.position.y = floorY;
        st.groundY = floorY;
        st.suspV -= Math.min(8, -st.vy * 5);       // suspension takes the hit
        if (st.vy < -1.2 && !st.flipping) {
          st.vy = -st.vy * 0.22;                  // small bounce
        } else {
          st.airborne = false;
          st.flipping = false;
          st.vy = 0;
          pivot.rotation.x = 0;
        }
      }
    } else if (g !== null) {
      car.position.y = g;
      st.groundY = g;
      pivot.rotation.x = lerp(pivot.rotation.x, 0, damp(10, dt));
    }

    // Fell out of the world: bring it back
    if (st.home && car.position.y < st.home.pos.y - 4) placeCar(st.home.pos, st.home.yaw);
  }

  // --- suspension: driving bounce + landing spring (model units) ---
  st.suspV += (-140 * st.susp - 11 * st.suspV) * dt;
  st.susp += st.suspV * dt;
  const k = st.speed / CFG.maxSpeed;
  body.position.y = st.susp + (Math.sin(st.t * 18) * 0.05 + Math.sin(st.t * 7.4) * 0.04) * k;
  body.rotation.x = Math.sin(st.t * 8.6) * 0.02 * k - st.steer * 0.05 * k;   // lean into turns
  body.rotation.z = -0.03 * (targetSpeed - st.speed) / CFG.maxSpeed;        // squat/dive

  // --- shadow on the ground under the car ---
  shadow.position.set(car.position.x, st.groundY + 0.002, car.position.z);
  shadow.rotation.y = car.rotation.y;
  const h = Math.max(0, car.position.y - st.groundY);
  shadow.material.opacity = THREE.MathUtils.clamp(1 - h * 3, 0.15, 1);
  shadow.scale.setScalar(1 + h * 1.5);
}

// =====================================================================
// Screen <-> world helpers
// =====================================================================
const pickRay = new THREE.Raycaster();
const groundPlane = new THREE.Plane(new THREE.Vector3(0, 1, 0), 0);

function viewCamera() {
  if (mode === 'ar' && renderer.xr.isPresenting) {
    const xc = renderer.xr.getCamera();
    return xc.cameras?.[0] || xc;
  }
  return camera;
}

// pt = { cx, y }: canvas-space pixel (un-mirrored)
function screenToPlane(pt, planeY) {
  if (!pt) return null;
  const cam = viewCamera();
  cam.updateMatrixWorld();
  pickRay.setFromCamera(new THREE.Vector2(pt.cx / W * 2 - 1, -(pt.y / H) * 2 + 1), cam);
  groundPlane.constant = -planeY;
  return pickRay.ray.intersectPlane(groundPlane, new THREE.Vector3());
}

// =====================================================================
// Hand tracking + gestures
// =====================================================================
let landmarker = null;
let lastVideoTime = -1;

const hand = {
  present: false, lastSeen: 0, gesture: 'none', pinch: false, steer: 0,
  tip: null, pinchPt: null, trail: [], flipUntil: 0, flipCooldown: 0,
};

async function loadHandTracker() {
  setHint('Loading hand tracking…');
  try {
    const { FilesetResolver, HandLandmarker } = await import(`${MP_BASE}/vision_bundle.mjs`);
    const fileset = await FilesetResolver.forVisionTasks(`${MP_BASE}/wasm`);
    const create = delegate => HandLandmarker.createFromOptions(fileset, {
      baseOptions: { modelAssetPath: HAND_MODEL, delegate },
      runningMode: 'VIDEO',
      numHands: 1,
      minHandDetectionConfidence: 0.5,
      minHandPresenceConfidence: 0.5,
      minTrackingConfidence: 0.5,
    });
    landmarker = await create('GPU').catch(() => create('CPU'));
    setHint('');
  } catch (err) {
    console.error(err);
    setHint('Hand tracking failed to load. Check your connection and reload.');
  }
}

// Map a normalized landmark to screen space.
//   x, y : where it appears on screen (what the user sees)
//   cx   : canvas-space x for 3D picking (the canvas is mirrored with the video)
function makeMapper(srcW, srcH, cover) {
  if (!cover) return (nx, ny) => ({ x: nx * W, y: ny * H, cx: nx * W });
  const s = Math.max(W / srcW, H / srcH);
  const dw = srcW * s, dh = srcH * s;
  const ox = (W - dw) / 2, oy = (H - dh) / 2;
  return (nx, ny) => {
    const raw = ox + nx * dw;
    return { x: mirrored ? W - raw : raw, y: oy + ny * dh, cx: raw };
  };
}

function handleResult(res, map, now) {
  const lm = res?.landmarks?.[0];
  if (!lm) {
    if (now - hand.lastSeen > 200) {
      hand.present = false;
      hand.pinch = false;
      hand.trail.length = 0;
      hand.tip = null;
    }
    return;
  }
  hand.present = true;
  hand.lastSeen = now;

  const d = (a, b) => Math.hypot(lm[a].x - lm[b].x, lm[a].y - lm[b].y);

  // Pinch (with hysteresis)
  const pinchD = d(4, 8);
  hand.pinch = hand.pinch ? pinchD < CFG.pinchOff : pinchD < CFG.pinchOn;

  // Open palm: all four fingers straight + thumb out
  const ext = (tip, pip) => d(tip, 0) > d(pip, 0) * 1.15;
  const palm = d(0, 9);
  const fingersOut = ext(8, 6) && ext(12, 10) && ext(16, 14) && ext(20, 18);
  const thumbOut = d(4, 9) > d(3, 9) && d(4, 9) > palm * 0.5;
  const open = fingersOut && thumbOut && !hand.pinch;

  // Smoothed screen positions
  const tip = map(lm[8].x, lm[8].y);
  const pp = map((lm[4].x + lm[8].x) / 2, (lm[4].y + lm[8].y) / 2);
  const sm = (prev, p, k) => prev ? { x: lerp(prev.x, p.x, k), y: lerp(prev.y, p.y, k), cx: lerp(prev.cx, p.cx, k) } : p;
  hand.tip = sm(hand.tip, tip, 0.6);
  hand.pinchPt = sm(hand.pinchPt, pp, 0.5);

  // Steering from horizontal hand position (what the user sees)
  let s = (hand.tip.x / W - 0.5) * 2.4;
  s = Math.abs(s) < 0.08 ? 0 : s;
  hand.steer = THREE.MathUtils.clamp(s, -1, 1);

  // Circle gesture -> flip
  const m = Math.min(W, H);
  hand.trail.push({ x: tip.x / m, y: tip.y / m });
  if (hand.trail.length > CFG.circleFrames) hand.trail.shift();
  if (!hand.pinch && now > hand.flipCooldown && st.placed && !st.airborne && !st.grabbed && isCircle(hand.trail)) {
    startFlip();
    hand.trail.length = 0;
    hand.flipCooldown = now + 1500;
    hand.flipUntil = now + 900;
  }

  hand.gesture = hand.pinch ? 'pinch' : open ? 'drive' : 'brake';
}

// Did the fingertip trace a full loop over the last N frames?
function isCircle(tr) {
  const n = tr.length;
  if (n < CFG.circleFrames) return false;
  let cx = 0, cy = 0;
  for (const p of tr) { cx += p.x; cy += p.y; }
  cx /= n; cy /= n;
  const rs = tr.map(p => Math.hypot(p.x - cx, p.y - cy));
  const r = rs.reduce((a, b) => a + b, 0) / n;
  if (r < 0.04) return false;
  const sd = Math.sqrt(rs.reduce((a, b) => a + (b - r) ** 2, 0) / n);
  if (sd / r > 0.38) return false;
  let sweep = 0;
  for (let i = 1; i < n; i++) {
    let da = Math.atan2(tr[i].y - cy, tr[i].x - cx) - Math.atan2(tr[i - 1].y - cy, tr[i - 1].x - cx);
    if (da > Math.PI) da -= Math.PI * 2;
    if (da < -Math.PI) da += Math.PI * 2;
    sweep += da;
  }
  return Math.abs(sweep) > Math.PI * 1.7;
}

// =====================================================================
// Camera mode: getUserMedia + gyroscope-anchored virtual table
// =====================================================================
let stream = null;

function stopCamera() {
  stream?.getTracks().forEach(t => t.stop());
  stream = null;
  video.srcObject = null;
}

async function startCamera() {
  stopCamera();
  stream = await navigator.mediaDevices.getUserMedia({
    audio: false,
    video: { facingMode: { ideal: facing }, width: { ideal: 640 }, height: { ideal: 480 }, frameRate: { ideal: 60 } },
  });
  video.srcObject = stream;
  await video.play();
  const actual = stream.getVideoTracks()[0]?.getSettings().facingMode;
  mirrored = (actual || facing) === 'user';
  video.classList.toggle('mirror', mirrored);
  canvas.classList.toggle('mirror', mirrored);
  lastVideoTime = -1;
}

// DeviceOrientation -> camera quaternion (same maths as three's old DeviceOrientationControls)
let orientation = null;
addEventListener('deviceorientation', e => { if (e.alpha !== null) orientation = e; });
const zee = new THREE.Vector3(0, 0, 1);
const eulerO = new THREE.Euler();
const q0 = new THREE.Quaternion();
const q1 = new THREE.Quaternion(-Math.sqrt(0.5), 0, 0, Math.sqrt(0.5));   // camera looks out the back
const qFront = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), Math.PI);
const qDefault = new THREE.Quaternion().setFromEuler(new THREE.Euler(-0.62, 0, 0));

async function requestGyro() {
  try {
    if (typeof DeviceOrientationEvent?.requestPermission === 'function') {
      await DeviceOrientationEvent.requestPermission();   // iOS 13+
    }
  } catch { /* fall back to a fixed camera */ }
}

function updateGyroCamera() {
  if (!orientation) {
    camera.quaternion.copy(qDefault);
    return;
  }
  const deg = THREE.MathUtils.DEG2RAD;
  const screenAngle = (screen.orientation?.angle ?? window.orientation ?? 0) * deg;
  eulerO.set(orientation.beta * deg, orientation.alpha * deg, -orientation.gamma * deg, 'YXZ');
  camera.quaternion.setFromEuler(eulerO).multiply(q1).multiply(q0.setFromAxisAngle(zee, -screenAngle));
  if (facing === 'user') camera.quaternion.multiply(qFront);
}

// Put the virtual table in front of wherever the phone is pointing and land the car on it
function placeVirtual() {
  updateGyroCamera();
  camera.updateMatrixWorld();
  const { f, yaw } = cameraYaw(camera);
  const c = camera.position.clone().addScaledVector(f, CFG.tableDist).setY(0);
  table.position.copy(c);
  table.rotation.y = yaw;
  floor.position.set(c.x, -CFG.floorDrop, c.z);
  virtualSurfaces.updateMatrixWorld(true);
  placeCar(c, yaw);
}

// =====================================================================
// AR mode: WebXR immersive-ar + hit-test (+ raw camera access for hands)
// =====================================================================
let xrSession = null, hitSource = null, xrFrameCount = 0, xrHandsOk = null, arHitValid = false;

async function arSupported() {
  try { return !!(await navigator.xr?.isSessionSupported('immersive-ar')); } catch { return false; }
}

async function startAR() {
  const session = await navigator.xr.requestSession('immersive-ar', {
    requiredFeatures: ['hit-test'],
    optionalFeatures: ['dom-overlay', 'camera-access'],
    domOverlay: { root: $('overlay') },
  });
  stopCamera();
  video.classList.remove('mirror');
  canvas.classList.remove('mirror');
  mirrored = false;
  mode = 'ar';
  xrSession = session;
  xrHandsOk = null;

  renderer.xr.enabled = true;
  renderer.xr.setReferenceSpaceType('local');
  await renderer.xr.setSession(session);

  const viewer = await session.requestReferenceSpace('viewer');
  hitSource = await session.requestHitTestSource({ space: viewer });

  clearPatches();
  st.placed = false;
  car.visible = shadow.visible = false;
  virtualSurfaces.visible = false;
  $('switchBtn').disabled = true;
  $('arBtn').textContent = 'Exit AR';
  setHint('Move your phone to scan a table, then tap to place the truck.<br>Scan the floor too so it can drop off the edge.');

  session.addEventListener('select', () => {
    if (!st.placed && arHitValid) placeOnReticle();
  });
  session.addEventListener('end', onAREnd);
}

async function onAREnd() {
  hitSource?.cancel?.();
  hitSource = null;
  xrSession = null;
  reticle.visible = false;
  renderer.xr.enabled = false;
  mode = 'camera';
  virtualSurfaces.visible = true;
  $('switchBtn').disabled = false;
  $('arBtn').textContent = 'Enter AR';
  setHint('');
  onResize();
  try { await startCamera(); } catch (e) { setHint(e.message); }
  placeVirtual();
}

function placeOnReticle() {
  const p = new THREE.Vector3().setFromMatrixPosition(reticle.matrix);
  const { yaw } = cameraYaw(viewCamera());
  placeCar(p, yaw);
  setHint('');
}

function clearPatches() {
  arPatches.clear();
  patchIndex.clear();
}

function addPatch(x, y, z) {
  const s = CFG.patchSize;
  const key = `${Math.round(x / s)},${Math.round(z / s)}`;
  const existing = patchIndex.get(key);
  if (existing) {
    // Same height: refine. Very different: the newest observation wins.
    existing.position.y = Math.abs(existing.position.y - y) < 0.04 ? lerp(existing.position.y, y, 0.2) : y;
    existing.updateMatrixWorld();
    return;
  }
  if (patchIndex.size >= CFG.maxPatches) return;
  const m = new THREE.Mesh(patchGeo, surfaceMat);
  m.position.set(Math.round(x / s) * s, y, Math.round(z / s) * s);
  m.updateMatrixWorld();
  arPatches.add(m);
  patchIndex.set(key, m);
}

function updateHitTest(frame) {
  if (!hitSource) return;
  const ref = renderer.xr.getReferenceSpace();
  const hits = frame.getHitTestResults(hitSource);
  const pose = hits[0]?.getPose(ref);
  arHitValid = false;
  if (pose) {
    const m = pose.transform.matrix;
    const horizontal = m[5] > 0.85;             // surface normal (local Y) points up
    arHitValid = horizontal;
    reticle.visible = !st.placed && horizontal;
    reticle.matrix.fromArray(m);
    if (horizontal) {
      const p = pose.transform.position;
      addPatch(p.x, p.y, p.z);
    }
  } else {
    reticle.visible = false;
  }
}

// Raw camera access: copy the XR camera texture into a 640px buffer for MediaPipe
const grab = { prog: null, buf: null, fbo: null, tex: null, loc: 0, uTex: null, w: 0, h: 0, pixels: null, binding: null };

function setupGrab(gl, w, h) {
  if (!grab.prog) {
    const sh = (type, src) => { const s = gl.createShader(type); gl.shaderSource(s, src); gl.compileShader(s); return s; };
    const p = gl.createProgram();
    gl.attachShader(p, sh(gl.VERTEX_SHADER,
      'attribute vec2 p; varying vec2 uv; void main(){ uv = vec2(p.x * 0.5 + 0.5, 0.5 - p.y * 0.5); gl_Position = vec4(p, 0.0, 1.0); }'));
    gl.attachShader(p, sh(gl.FRAGMENT_SHADER,
      'precision mediump float; varying vec2 uv; uniform sampler2D t; void main(){ gl_FragColor = texture2D(t, uv); }'));
    gl.linkProgram(p);
    grab.prog = p;
    grab.loc = gl.getAttribLocation(p, 'p');
    grab.uTex = gl.getUniformLocation(p, 't');
    grab.buf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, grab.buf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
  }
  if (grab.tex) { gl.deleteTexture(grab.tex); gl.deleteFramebuffer(grab.fbo); }
  grab.tex = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, grab.tex);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  grab.fbo = gl.createFramebuffer();
  gl.bindFramebuffer(gl.FRAMEBUFFER, grab.fbo);
  gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, grab.tex, 0);
  grab.w = w; grab.h = h;
  grab.pixels = new Uint8ClampedArray(w * h * 4);
}

function grabXRCamera(frame) {
  const pose = frame.getViewerPose(renderer.xr.getReferenceSpace());
  const view = pose?.views[0];
  if (!view?.camera || typeof XRWebGLBinding === 'undefined') return null;
  const gl = renderer.getContext();
  grab.binding ??= new XRWebGLBinding(frame.session, gl);
  const camTex = grab.binding.getCameraImage(view.camera);
  if (!camTex) return null;

  const s = 640 / Math.max(view.camera.width, view.camera.height);
  const w = Math.round(view.camera.width * s), h = Math.round(view.camera.height * s);
  if (w !== grab.w || h !== grab.h) setupGrab(gl, w, h);

  // The texture is only valid inside this frame callback: draw it to our FBO and read it back
  gl.bindVertexArray?.(null);
  gl.bindFramebuffer(gl.FRAMEBUFFER, grab.fbo);
  gl.viewport(0, 0, w, h);
  for (const cap of [gl.DEPTH_TEST, gl.BLEND, gl.SCISSOR_TEST, gl.CULL_FACE, gl.STENCIL_TEST]) gl.disable(cap);
  gl.colorMask(true, true, true, true);
  gl.useProgram(grab.prog);
  gl.bindBuffer(gl.ARRAY_BUFFER, grab.buf);
  gl.enableVertexAttribArray(grab.loc);
  gl.vertexAttribPointer(grab.loc, 2, gl.FLOAT, false, 0, 0);
  gl.activeTexture(gl.TEXTURE0);
  gl.bindTexture(gl.TEXTURE_2D, camTex);
  gl.uniform1i(grab.uTex, 0);
  gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
  gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, grab.pixels);
  gl.disableVertexAttribArray(grab.loc);
  gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  renderer.resetState();
  return new ImageData(grab.pixels, w, h);
}

// =====================================================================
// HUD
// =====================================================================
const LABELS = {
  none: 'Show your hand',
  drive: '✋ Driving',
  brake: '✊ Braking',
  pinch: '🤏 Dragging',
  flip: '🔄 Flip!',
};
let shownGesture = '';

function updateHUD(now) {
  const g = !hand.present ? 'none' : now < hand.flipUntil ? 'flip' : hand.gesture;
  if (g !== shownGesture) {
    shownGesture = g;
    $('gesture').textContent = LABELS[g];
    $('status').classList.toggle('active', g !== 'none');
  }
  if (hand.present && hand.tip) {
    cursorEl.style.transform = `translate3d(${hand.tip.x}px, ${hand.tip.y}px, 0)`;
    cursorEl.className = `on ${hand.gesture}`;
  } else {
    cursorEl.className = '';
  }
}

function setHint(html) { $('hint').innerHTML = html; }

// =====================================================================
// Main loop
// =====================================================================
const clock = new THREE.Clock();
let fpsFrames = 0, fpsTime = 0;

renderer.setAnimationLoop((_, frame) => {
  const dt = Math.min(clock.getDelta(), 0.05);
  const now = performance.now();

  if (mode === 'camera') {
    updateGyroCamera();
    if (landmarker && video.readyState >= 2 && video.currentTime !== lastVideoTime) {
      lastVideoTime = video.currentTime;
      const map = makeMapper(video.videoWidth, video.videoHeight, true);
      handleResult(landmarker.detectForVideo(video, now), map, now);
    }
  } else if (mode === 'ar' && frame) {
    updateHitTest(frame);
    // Track hands on every other XR frame (~30 Hz) to keep rendering at 60
    if (landmarker && (xrFrameCount++ & 1) === 0 && xrHandsOk !== false) {
      const img = grabXRCamera(frame);
      if (img) {
        xrHandsOk = true;
        handleResult(landmarker.detectForVideo(img, now), makeMapper(img.width, img.height, false), now);
      } else if (xrHandsOk === null && xrFrameCount > 30) {
        xrHandsOk = false;
        setHint('This browser does not share the AR camera image, so hand tracking is off in AR.<br>Use camera mode for gestures.');
      }
    }
  }

  if (mode !== 'idle') {
    if (!hand.present || now - hand.lastSeen > 200) handleResult(null, null, now);
    updateCar(dt);
    updateHUD(now);
  }
  renderer.render(scene, camera);

  fpsFrames++;
  fpsTime += dt;
  if (fpsTime >= 0.5) {
    $('fps').textContent = `${Math.round(fpsFrames / fpsTime)} fps`;
    fpsFrames = 0;
    fpsTime = 0;
  }
});

// =====================================================================
// UI wiring
// =====================================================================
function onResize() {
  W = innerWidth;
  H = innerHeight;
  if (renderer.xr.isPresenting) return;
  renderer.setPixelRatio(window.devicePixelRatio);
  renderer.setSize(W, H, false);
  fitCamera();
}
addEventListener('resize', onResize);

function cameraError(err) {
  if (err?.name === 'NotAllowedError') return 'Camera permission was denied. Allow it in your browser settings.';
  if (!window.isSecureContext) return 'The camera needs HTTPS. Open the GitHub Pages link.';
  return err?.message || 'Could not open the camera.';
}

$('startBtn').addEventListener('click', async () => {
  $('startMsg').textContent = '';
  await requestGyro();
  try {
    if (!navigator.mediaDevices?.getUserMedia) throw new Error('Camera API not available.');
    await startCamera();
  } catch (err) {
    $('startMsg').textContent = cameraError(err);
    return;
  }
  mode = 'camera';
  $('start').classList.add('hidden');
  setTimeout(placeVirtual, 350);   // give the gyroscope a moment to report
  loadHandTracker();
});

$('startArBtn').addEventListener('click', async () => {
  $('startMsg').textContent = '';
  try {
    await startAR();
  } catch (err) {
    $('startMsg').textContent = `AR could not start: ${err.message}`;
    return;
  }
  $('start').classList.add('hidden');
  loadHandTracker();
});

$('arBtn').addEventListener('click', async () => {
  if (xrSession) { xrSession.end(); return; }
  try { await startAR(); } catch (err) { setHint(`AR could not start: ${err.message}`); }
});

$('switchBtn').addEventListener('click', async () => {
  if (mode !== 'camera') return;
  const btn = $('switchBtn');
  btn.disabled = true;
  facing = facing === 'user' ? 'environment' : 'user';
  try {
    await startCamera();
  } catch (err) {
    facing = facing === 'user' ? 'environment' : 'user';   // revert
    setHint(cameraError(err));
    await startCamera().catch(() => {});
  }
  hand.tip = hand.pinchPt = null;
  hand.trail.length = 0;
  placeVirtual();
  btn.disabled = false;
});

$('resetBtn').addEventListener('click', () => {
  if (mode === 'camera') placeVirtual();
  else if (mode === 'ar') {
    if (arHitValid) placeOnReticle();                     // land where the phone is pointing
    else if (st.home) placeCar(st.home.pos, st.home.yaw); // otherwise back to the last spot
  }
});

// Taps on HUD buttons shouldn't also count as an AR "select"
for (const b of document.querySelectorAll('#overlay button')) {
  b.addEventListener('beforexrselect', e => e.preventDefault());
}

arSupported().then(ok => {
  $('startArBtn').hidden = !ok;
  $('arBtn').hidden = !ok;
});
