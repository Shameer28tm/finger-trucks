import * as THREE from 'three';

// =====================================================================
// Config
// =====================================================================
const MP_BASE = 'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14';
const HAND_MODEL = 'https://storage.googleapis.com/mediapipe-models/hand_landmarker/hand_landmarker/float16/1/hand_landmarker.task';

const CFG = {
  pinchOn: 0.045,          // thumb tip <-> index tip (normalized) to start a pinch
  pinchOff: 0.06,          // hysteresis so the pinch doesn't flicker
  steerDeadzone: 0.15,     // ±15% of screen width around the centre = drive dead straight
  maxSpeed: 0.3,           // m/s at 1.0× size (scales with size)
  accel: 2.5,              // lerp rate towards cruising speed
  brakeFist: 14,           // fist: near-instant stop
  coast: 2.5,              // any other pose: roll to a stop
  turnRate: 2.2,           // rad/s at full lock and full speed
  gravity: 9.8,
  flipV0: 2.4,             // flip launch velocity (m/s) at 1.0× size
  circleFrames: 25,
  carScale: 0.065,         // model units -> metres at 1.0× (~36 cm long)
  sizeMin: 0.5, sizeMax: 2.0,
  camWidth: 480, camHeight: 360,   // tracking input resolution
  inferFps: 30,
  camHeight3D: 0.4,        // camera mode: phone height above the virtual table
  tableDist: 0.6,
  tableSize: [1.2, 0.9],
  floorDrop: 0.72,         // table height above the floor
  patchSize: 0.1,          // AR surface map cell size (m)
  maxPatches: 1500,
};

const $ = id => document.getElementById(id);
const video = $('video'), canvas = $('scene'), cursorEl = $('cursor');
const { lerp, clamp } = THREE.MathUtils;
const damp = (rate, dt) => 1 - Math.exp(-rate * dt);   // frame-rate independent lerp factor

let W = innerWidth, H = innerHeight;
let mode = 'idle';        // 'idle' | 'camera' | 'ar'
let phase = 'intro';      // 'intro' | 'setup' (size + position) | 'play' (anchored, gestures on)
const isTouch = matchMedia('(pointer: coarse)').matches;
let facing = isTouch ? 'environment' : 'user';
let mirrored = false;

// Scratch objects reused every frame (no per-frame garbage)
const _v1 = new THREE.Vector3(), _v2 = new THREE.Vector3(), _f = new THREE.Vector3();
const _ndc = new THREE.Vector2(), _hit = new THREE.Vector3();

// =====================================================================
// Renderer + scene
// =====================================================================
const renderer = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: true, powerPreference: 'high-performance' });
const pixelRatio = () => Math.min(window.devicePixelRatio || 1, 2);   // 3× screens cost ~2× the GPU for no visible gain
renderer.setPixelRatio(pixelRatio());
renderer.setSize(W, H, false);
renderer.setClearColor(0x000000, 0);

const scene = new THREE.Scene();
const camera = new THREE.PerspectiveCamera(60, W / H, 0.01, 60);
camera.position.set(0, CFG.camHeight3D, 0);   // fixed world position; only its rotation follows the phone
scene.add(camera);

// Match a phone camera: ~60° across the narrow side of the screen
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
//   camera mode: a virtual table + floor, fixed in world space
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
// The truck: car (world position + yaw) -> pivot (flip) -> model
// =====================================================================
const WHEEL_R = 1.1, WHEEL_W = 0.9, AXLE_X = 1.9, TRACK_Z = 1.55;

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
model.rotation.y = -Math.PI / 2;     // model faces +X; the car drives along +Z (translateZ)
const pivot = new THREE.Group();
pivot.add(model);
const car = new THREE.Group();
car.add(pivot);
car.visible = false;
scene.add(car);

// Soft blob shadow (unit = model units, scaled with the truck)
const shadow = (() => {
  const c = document.createElement('canvas');
  c.width = c.height = 128;
  const g = c.getContext('2d');
  const grd = g.createRadialGradient(64, 64, 0, 64, 64, 64);
  grd.addColorStop(0, 'rgba(0,0,0,0.55)');
  grd.addColorStop(1, 'rgba(0,0,0,0)');
  g.fillStyle = grd;
  g.fillRect(0, 0, 128, 128);
  const m = new THREE.Mesh(new THREE.PlaneGeometry(8.4, 5.2).rotateX(-Math.PI / 2),
    new THREE.MeshBasicMaterial({ map: new THREE.CanvasTexture(c), transparent: true, depthWrite: false }));
  m.renderOrder = -1;
  m.visible = false;
  scene.add(m);
  return m;
})();

// ---------------------------------------------------------------------
// Size (0.5× – 2.0×), applied live
// ---------------------------------------------------------------------
let sizeMul = 1;
let S = CFG.carScale;   // metres per model unit at the current size

function applySize(mul) {
  sizeMul = clamp(mul, CFG.sizeMin, CFG.sizeMax);
  S = CFG.carScale * sizeMul;
  model.scale.setScalar(S);
  const pivotH = 2.0 * S;           // flip around the body's centre
  pivot.position.y = pivotH;
  model.position.y = -pivotH;
  $('sizeVal').textContent = `${sizeMul.toFixed(2)}×`;
  $('sizeSlider').value = sizeMul;
  for (const b of document.querySelectorAll('[data-size]')) {
    b.classList.toggle('active', Math.abs(+b.dataset.size - sizeMul) < 0.01);
  }
  try { localStorage.setItem('truckSize', sizeMul); } catch { /* private mode */ }
}
applySize(parseFloat(localStorage.getItem('truckSize')) || 1);

// =====================================================================
// Car state + physics
// =====================================================================
const st = {
  placed: false, speed: 0, steer: 0, vy: 0, airborne: false,
  flipping: false, flipT: 0, flipDur: 1, grabbed: false, grabPlaneY: 0,
  grabOffset: new THREE.Vector3(), groundY: 0, t: 0, susp: 0, suspV: 0,
  hasHome: false, homePos: new THREE.Vector3(), homeYaw: 0,
};

const rayDown = new THREE.Raycaster();
rayDown.far = 30;
const DOWN = new THREE.Vector3(0, -1, 0);
const hitList = [];

// Highest surface directly below the car (a little above its base so it can mount small steps)
function groundBelow() {
  rayDown.set(_v1.copy(car.position).setY(car.position.y + 0.03 * sizeMul), DOWN);
  hitList.length = 0;
  rayDown.intersectObjects(surfaceList(), false, hitList);
  return hitList.length ? hitList[0].point.y : null;
}

// Set the car's world anchor. Nothing else ever moves it except driving, dragging and gravity.
function placeCar(pos, yaw) {
  car.position.copy(pos);
  car.rotation.set(0, yaw, 0);
  pivot.rotation.set(0, 0, 0);
  st.placed = true;
  st.speed = st.steer = st.vy = st.susp = st.suspV = 0;
  st.airborne = st.flipping = st.grabbed = false;
  st.groundY = pos.y;
  st.homePos.copy(pos);
  st.homeYaw = yaw;
  st.hasHome = true;
  car.visible = shadow.visible = true;
}

// Horizontal heading of a camera (writes into _f), as a yaw that points the car away from it
function cameraYaw(cam) {
  cam.getWorldDirection(_f);
  _f.y = 0;
  if (_f.lengthSq() < 1e-4) _f.set(0, 0, -1);
  _f.normalize();
  return Math.atan2(_f.x, _f.z);
}

function startFlip() {
  const v0 = CFG.flipV0 * Math.sqrt(sizeMul);
  st.airborne = true;
  st.flipping = true;
  st.vy = v0;
  st.flipT = 0;
  st.flipDur = 2 * v0 / CFG.gravity;
}

const ease = x => x * x * (3 - 2 * x);

function updateCar(dt, controls) {
  if (!st.placed) return;
  st.t += dt;
  const maxSpeed = CFG.maxSpeed * sizeMul;
  const g = controls && hand.present ? hand.gesture : 'none';

  // --- throttle: open palm drives, fist stops hard, anything else rolls to a stop ---
  if (g === 'drive') st.speed = lerp(st.speed, maxSpeed, damp(CFG.accel, dt));
  else st.speed = lerp(st.speed, 0, damp(g === 'brake' ? CFG.brakeFist : CFG.coast, dt));
  if (g !== 'drive' && st.speed < (g === 'brake' ? 0.02 : 0.003) * sizeMul) st.speed = 0;

  // --- steering: zero unless the hand is outside the centre deadzone ---
  const targetSteer = g === 'none' || g === 'pinch' ? 0 : hand.steer;
  st.steer = lerp(st.steer, targetSteer, damp(10, dt));
  if (targetSteer === 0 && Math.abs(st.steer) < 0.02) st.steer = 0;   // snap: dead straight

  // --- pinch: hold & drag along the surface plane ---
  if (g === 'pinch' && !st.airborne) {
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
      car.position.y = lerp(car.position.y, st.grabPlaneY + 0.03 * sizeMul, k);
      st.speed = 0;
    }
  } else if (st.grabbed) {
    st.grabbed = false;            // released: let gravity decide where it lands
    st.airborne = true;
    st.vy = 0;
  }

  if (!st.grabbed) {
    // --- steering + forward drive (a real car only turns while moving) ---
    if (st.steer !== 0 && st.speed > 0) {
      car.rotation.y -= st.steer * CFG.turnRate * dt * (st.speed / maxSpeed);
    }
    if (st.speed > 0) {
      car.translateZ(st.speed * dt);
      const spin = (st.speed * dt) / (WHEEL_R * S);
      for (let i = 0; i < wheels.length; i++) wheels[i].rotation.z -= spin;
    }

    // --- ground / gravity (downward raycast) ---
    const ground = groundBelow();
    if (ground === null) {
      // Camera mode: off every surface -> keep falling. AR: unscanned area -> hold height.
      if (mode !== 'ar' && !st.airborne) { st.airborne = true; st.vy = 0; }
    } else if (!st.airborne && car.position.y - ground > 0.01) {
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
        pivot.rotation.x = lerp(pivot.rotation.x, clamp(-st.vy * 0.12, 0, 0.5), damp(6, dt)); // nose dips
      }

      const floorY = ground ?? (mode === 'ar' ? st.groundY : -Infinity);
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
    } else if (ground !== null) {
      car.position.y = ground;
      st.groundY = ground;
      pivot.rotation.x = lerp(pivot.rotation.x, 0, damp(10, dt));
    }

    // Fell out of the world: bring it back
    if (st.hasHome && car.position.y < st.homePos.y - 4) placeCar(st.homePos, st.homeYaw);
  }

  // --- suspension: driving bounce + landing spring (model units) ---
  st.suspV += (-140 * st.susp - 11 * st.suspV) * dt;
  st.susp += st.suspV * dt;
  const k = st.speed / maxSpeed;
  body.position.y = st.susp + (Math.sin(st.t * 18) * 0.05 + Math.sin(st.t * 7.4) * 0.04) * k;
  body.rotation.x = Math.sin(st.t * 8.6) * 0.02 * k - st.steer * 0.05 * k;   // lean into turns
  body.rotation.z = g === 'brake' ? -0.04 * k : 0;                          // nose dive on hard brake

  // --- shadow on the ground under the car ---
  shadow.position.set(car.position.x, st.groundY + 0.002, car.position.z);
  shadow.rotation.y = car.rotation.y;
  const h = Math.max(0, car.position.y - st.groundY);
  shadow.material.opacity = clamp(1 - h * 3 / sizeMul, 0.15, 1);
  shadow.scale.setScalar(S * (1 + h * 1.5 / sizeMul));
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

// pt = { cx, y }: canvas-space pixel (un-mirrored). Returns the shared _hit vector or null.
function screenToPlane(pt, planeY) {
  if (!pt.valid) return null;
  const cam = viewCamera();
  cam.updateMatrixWorld();
  pickRay.setFromCamera(_ndc.set(pt.cx / W * 2 - 1, -(pt.y / H) * 2 + 1), cam);
  groundPlane.constant = -planeY;
  return pickRay.ray.intersectPlane(groundPlane, _hit);
}

// =====================================================================
// Hand tracking + gestures
// =====================================================================
let landmarker = null, landmarkerLoading = null;

const hand = {
  present: false, lastSeen: 0, gesture: 'none', pinch: false, steer: 0,
  tip: { x: 0, y: 0, cx: 0, valid: false },
  pinchPt: { x: 0, y: 0, cx: 0, valid: false },
  flipUntil: 0, flipCooldown: 0,
};
const _raw = { x: 0, y: 0, cx: 0 };

// Fingertip trail for the circle gesture (ring buffer, no allocations)
const TR = CFG.circleFrames;
const trX = new Float32Array(TR), trY = new Float32Array(TR);
let trN = 0, trI = 0;
const trailClear = () => { trN = 0; trI = 0; };
function trailPush(x, y) {
  trX[trI] = x; trY[trI] = y;
  trI = (trI + 1) % TR;
  if (trN < TR) trN++;
}

function resetHand() {
  hand.present = hand.pinch = false;
  hand.gesture = 'none';
  hand.steer = 0;
  hand.tip.valid = hand.pinchPt.valid = false;
  trailClear();
}

function loadHandTracker() {
  landmarkerLoading ??= (async () => {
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
    } catch (err) {
      console.error(err);
      setHint('Hand tracking failed to load. Check your connection and reload.');
    }
  })();
  return landmarkerLoading;
}

// Normalized landmark -> screen space. x,y = where the user sees it; cx = canvas x for 3D picking.
const mapP = { cover: true, ox: 0, oy: 0, dw: 1, dh: 1 };
function setMap(srcW, srcH, cover) {
  mapP.cover = cover;
  if (!cover) return;
  const s = Math.max(W / srcW, H / srcH);
  mapP.dw = srcW * s; mapP.dh = srcH * s;
  mapP.ox = (W - mapP.dw) / 2; mapP.oy = (H - mapP.dh) / 2;
}
function mapPoint(nx, ny, out) {
  if (!mapP.cover) { out.x = out.cx = nx * W; out.y = ny * H; return out; }
  const raw = mapP.ox + nx * mapP.dw;
  out.cx = raw;
  out.x = mirrored ? W - raw : raw;
  out.y = mapP.oy + ny * mapP.dh;
  return out;
}
function smoothInto(dst, src, k) {
  if (!dst.valid) { dst.x = src.x; dst.y = src.y; dst.cx = src.cx; dst.valid = true; return; }
  dst.x = lerp(dst.x, src.x, k); dst.y = lerp(dst.y, src.y, k); dst.cx = lerp(dst.cx, src.cx, k);
}

function handleLandmarks(lm, now) {
  if (!lm) {
    if (now - hand.lastSeen > 200) resetHand();
    return;
  }
  hand.present = true;
  hand.lastSeen = now;

  const d = (a, b) => Math.hypot(lm[a].x - lm[b].x, lm[a].y - lm[b].y);
  const extended = (tip, pip) => d(tip, 0) > d(pip, 0) * 1.15;
  const curled = (tip, pip) => d(tip, 0) < d(pip, 0);

  const lowerCurled = curled(12, 10) && curled(16, 14) && curled(20, 18);
  const fist = lowerCurled && curled(8, 6);

  // Pinch (with hysteresis). A fist can bring the thumb near the index tip, so it never counts.
  const pinchD = d(4, 8);
  hand.pinch = !lowerCurled && (hand.pinch ? pinchD < CFG.pinchOff : pinchD < CFG.pinchOn);

  // Open palm: all four fingers straight + thumb out
  const palm = d(0, 9);
  const thumbOut = d(4, 9) > d(3, 9) && d(4, 9) > palm * 0.5;
  const open = !hand.pinch && thumbOut && extended(8, 6) && extended(12, 10) && extended(16, 14) && extended(20, 18);

  hand.gesture = hand.pinch ? 'pinch' : open ? 'drive' : fist ? 'brake' : 'idle';

  // Smoothed screen positions
  smoothInto(hand.tip, mapPoint(lm[8].x, lm[8].y, _raw), 0.6);
  smoothInto(hand.pinchPt, mapPoint((lm[4].x + lm[8].x) / 2, (lm[4].y + lm[8].y) / 2, _raw), 0.5);

  // Steering: 0 inside the ±deadzone, then remapped 0..1 out to the screen edge
  const nx = hand.tip.x / W;
  const lo = 0.5 - CFG.steerDeadzone, hi = 0.5 + CFG.steerDeadzone;
  hand.steer = nx < lo ? -clamp((lo - nx) / lo, 0, 1) : nx > hi ? clamp((nx - hi) / (1 - hi), 0, 1) : 0;

  // Circle gesture -> flip
  mapPoint(lm[8].x, lm[8].y, _raw);
  const m = Math.min(W, H);
  trailPush(_raw.x / m, _raw.y / m);
  if (!hand.pinch && now > hand.flipCooldown && st.placed && !st.airborne && !st.grabbed && isCircle()) {
    startFlip();
    trailClear();
    hand.flipCooldown = now + 1500;
    hand.flipUntil = now + 900;
  }
}

// Did the fingertip trace a full loop over the last N frames?
function isCircle() {
  if (trN < TR) return false;
  let cx = 0, cy = 0;
  for (let i = 0; i < TR; i++) { cx += trX[i]; cy += trY[i]; }
  cx /= TR; cy /= TR;
  let r = 0;
  for (let i = 0; i < TR; i++) r += Math.hypot(trX[i] - cx, trY[i] - cy);
  r /= TR;
  if (r < 0.04) return false;
  let v = 0;
  for (let i = 0; i < TR; i++) v += (Math.hypot(trX[i] - cx, trY[i] - cy) - r) ** 2;
  if (Math.sqrt(v / TR) / r > 0.38) return false;
  let sweep = 0;
  let prev = Math.atan2(trY[trI] - cy, trX[trI] - cx);   // oldest sample
  for (let k = 1; k < TR; k++) {
    const i = (trI + k) % TR;
    const a = Math.atan2(trY[i] - cy, trX[i] - cx);
    let da = a - prev;
    if (da > Math.PI) da -= Math.PI * 2;
    if (da < -Math.PI) da += Math.PI * 2;
    sweep += da;
    prev = a;
  }
  return Math.abs(sweep) > Math.PI * 1.7;
}

// ---------------------------------------------------------------------
// Inference scheduling (camera mode): driven by new video frames via
// requestVideoFrameCallback and capped at 30 Hz, separate from the 60 FPS render loop.
// ---------------------------------------------------------------------
let lastInfer = 0, rvfcToken = 0, lastVideoTime = -1;
const hasRVFC = 'requestVideoFrameCallback' in HTMLVideoElement.prototype;

function inferVideoFrame() {
  if (phase !== 'play' || mode !== 'camera' || !landmarker || video.readyState < 2) return;
  const now = performance.now();
  if (now - lastInfer < 1000 / CFG.inferFps - 3) return;
  lastInfer = now;
  setMap(video.videoWidth, video.videoHeight, true);
  const res = landmarker.detectForVideo(video, now);
  handleLandmarks(res.landmarks?.[0] ?? null, now);
}

function armVideoCallbacks() {
  if (!hasRVFC) return;
  const token = ++rvfcToken;
  const onFrame = () => {
    if (token !== rvfcToken || !stream) return;   // camera restarted: retire this loop
    inferVideoFrame();
    video.requestVideoFrameCallback(onFrame);
  };
  video.requestVideoFrameCallback(onFrame);
}

// =====================================================================
// Camera mode: getUserMedia + gyroscope-driven camera, world-fixed scene
// =====================================================================
let stream = null;

function stopCamera() {
  rvfcToken++;
  stream?.getTracks().forEach(t => t.stop());
  stream = null;
  video.srcObject = null;
}

async function startCamera() {
  stopCamera();
  stream = await navigator.mediaDevices.getUserMedia({
    audio: false,
    video: {
      facingMode: { ideal: facing },
      width: { ideal: CFG.camWidth }, height: { ideal: CFG.camHeight },
      frameRate: { ideal: 30 },
    },
  });
  video.srcObject = stream;
  await video.play();
  const actual = stream.getVideoTracks()[0]?.getSettings().facingMode;
  mirrored = (actual || facing) === 'user';
  video.classList.toggle('mirror', mirrored);
  canvas.classList.toggle('mirror', mirrored);
  lastVideoTime = -1;
  armVideoCallbacks();
}

// --- Device orientation -> camera rotation only (the scene never moves) ---
// Some Android builds only fire `deviceorientationabsolute`; iOS only `deviceorientation`.
// Use whichever delivers data first and stick with it so the heading reference never jumps.
let orientation = null, orientSource = null, orientStamp = 0;
function onOrientation(e, source) {
  if (e.alpha === null || e.beta === null) return;
  if (orientSource && orientSource !== source) return;
  orientSource = source;
  orientation = e;
  orientStamp = performance.now();
}
addEventListener('deviceorientation', e => onOrientation(e, 'relative'));
addEventListener('deviceorientationabsolute', e => onOrientation(e, 'absolute'));

const zee = new THREE.Vector3(0, 0, 1);
const eulerO = new THREE.Euler();
const q0 = new THREE.Quaternion();
const q1 = new THREE.Quaternion(-Math.sqrt(0.5), 0, 0, Math.sqrt(0.5));   // camera looks out the back
const qFront = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), Math.PI);
const qDefault = new THREE.Quaternion().setFromEuler(new THREE.Euler(-0.62, 0, 0));
const DEG = THREE.MathUtils.DEG2RAD;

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
  const screenAngle = (screen.orientation?.angle ?? window.orientation ?? 0) * DEG;
  eulerO.set(orientation.beta * DEG, orientation.alpha * DEG, -orientation.gamma * DEG, 'YXZ');
  camera.quaternion.setFromEuler(eulerO).multiply(q1).multiply(q0.setFromAxisAngle(zee, -screenAngle));
  if (facing === 'user') camera.quaternion.multiply(qFront);
}

// Put the virtual table (and the truck on it) in front of where the phone points.
// Called every frame during setup, then once on Start; afterwards the scene stays fixed in world space.
function anchorVirtual() {
  camera.updateMatrixWorld();
  const yaw = cameraYaw(camera);
  _v2.copy(camera.position).addScaledVector(_f, CFG.tableDist).setY(0);
  table.position.copy(_v2);
  table.rotation.y = yaw;
  floor.position.set(_v2.x, -CFG.floorDrop, _v2.z);
  virtualSurfaces.updateMatrixWorld(true);
  placeCar(_v2, yaw);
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
  $('arBtn').textContent = 'Exit AR';
  session.addEventListener('end', onAREnd);
  enterSetup();
}

async function onAREnd() {
  hitSource?.cancel?.();
  hitSource = null;
  xrSession = null;
  reticle.visible = false;
  renderer.xr.enabled = false;
  mode = 'camera';
  virtualSurfaces.visible = true;
  $('arBtn').textContent = 'Enter AR';
  onResize();
  try { await startCamera(); } catch (e) { setHint(e.message); }
  enterSetup();
}

function placeOnReticle() {
  _v2.setFromMatrixPosition(reticle.matrix);
  placeCar(_v2, cameraYaw(viewCamera()));
}

function clearPatches() {
  arPatches.clear();
  patchIndex.clear();
}

function addPatch(x, y, z) {
  const s = CFG.patchSize;
  const ix = Math.round(x / s), iz = Math.round(z / s);
  const key = ix * 100003 + iz;
  const existing = patchIndex.get(key);
  if (existing) {
    // Same height: refine. Very different: the newest observation wins.
    existing.position.y = Math.abs(existing.position.y - y) < 0.04 ? lerp(existing.position.y, y, 0.2) : y;
    existing.updateMatrixWorld();
    return;
  }
  if (patchIndex.size >= CFG.maxPatches) return;
  const m = new THREE.Mesh(patchGeo, surfaceMat);
  m.position.set(ix * s, y, iz * s);
  m.updateMatrixWorld();
  arPatches.add(m);
  patchIndex.set(key, m);
}

function updateHitTest(frame) {
  arHitValid = false;
  if (!hitSource) return;
  const hits = frame.getHitTestResults(hitSource);
  const pose = hits.length ? hits[0].getPose(renderer.xr.getReferenceSpace()) : null;
  if (pose) {
    const m = pose.transform.matrix;
    arHitValid = m[5] > 0.85;                    // surface normal (local Y) points up
    reticle.matrix.fromArray(m);
    if (arHitValid) {
      const p = pose.transform.position;
      addPatch(p.x, p.y, p.z);
    }
  }
  reticle.visible = phase === 'setup' && arHitValid;
}

// Raw camera access: copy the XR camera texture into a small buffer for MediaPipe
const grab = { prog: null, buf: null, fbo: null, tex: null, loc: 0, uTex: null, w: 0, h: 0, pixels: null, image: null, binding: null };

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
  grab.image = new ImageData(grab.pixels, w, h);
}

function grabXRCamera(frame) {
  const pose = frame.getViewerPose(renderer.xr.getReferenceSpace());
  const view = pose?.views[0];
  if (!view?.camera || typeof XRWebGLBinding === 'undefined') return null;
  const gl = renderer.getContext();
  grab.binding ??= new XRWebGLBinding(frame.session, gl);
  const camTex = grab.binding.getCameraImage(view.camera);
  if (!camTex) return null;

  const s = CFG.camWidth / Math.max(view.camera.width, view.camera.height);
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
  return grab.image;
}

function inferXRFrame(frame) {
  if (phase !== 'play' || !landmarker || xrHandsOk === false) return;
  if ((xrFrameCount++ & 1) !== 0) return;   // every other XR frame (~30 Hz)
  const img = grabXRCamera(frame);
  const now = performance.now();
  if (img) {
    xrHandsOk = true;
    setMap(img.width, img.height, false);
    const res = landmarker.detectForVideo(img, now);
    handleLandmarks(res.landmarks?.[0] ?? null, now);
  } else if (xrHandsOk === null && xrFrameCount > 30) {
    xrHandsOk = false;
    setHint('This browser does not share the AR camera image, so hand tracking is off in AR.<br>Use camera mode for gestures.');
  }
}

// =====================================================================
// Phases: setup (size + position) -> play (anchored, gestures on)
// =====================================================================
function setPhase(p) {
  phase = p;
  document.body.dataset.phase = p;
}

function enterSetup() {
  setPhase('setup');
  resetHand();
  $('gesture').textContent = 'Set up';
  $('status').classList.remove('active');
  setHint(mode === 'ar'
    ? 'Point at a table or floor, set the size, then tap Start.'
    : 'Point at your table, set the size, then tap Start.');
}

function startPlay() {
  if (mode === 'ar') {
    if (!arHitValid) { setHint('Point at a table or floor until the ring appears, then tap Start.'); return; }
    placeOnReticle();
    reticle.visible = false;
  } else {
    updateGyroCamera();
    anchorVirtual();            // lock the world anchor once, here
  }
  setPhase('play');
  resetHand();
  shownGesture = '';
  if (landmarker) {
    setHint(gyroHint());
  } else {
    setHint('Loading hand tracking…');
    loadHandTracker().then(() => { if (phase === 'play') setHint(landmarker ? gyroHint() : $('hint').innerHTML); });
  }
}

function gyroHint() {
  if (mode !== 'camera' || !isTouch || orientation) return '';
  return 'No motion-sensor data: the truck can’t stay locked in place when you turn the phone.';
}

// =====================================================================
// HUD
// =====================================================================
const LABELS = {
  none: 'Show your hand',
  idle: '☝️ Ready',
  drive: '✋ Driving',
  brake: '✊ Stop',
  pinch: '🤏 Dragging',
  flip: '🔄 Flip!',
};
let shownGesture = '', cursorClass = '';

function updateHUD(now) {
  const g = !hand.present ? 'none' : now < hand.flipUntil ? 'flip' : hand.gesture;
  if (g !== shownGesture) {
    shownGesture = g;
    $('gesture').textContent = LABELS[g];
    $('status').classList.toggle('active', g !== 'none');
  }
  const cls = hand.present && hand.tip.valid ? `on ${hand.gesture}` : '';
  if (cls !== cursorClass) { cursorClass = cls; cursorEl.className = cls; }
  if (cls) cursorEl.style.transform = `translate3d(${hand.tip.x.toFixed(1)}px,${hand.tip.y.toFixed(1)}px,0)`;
}

function setHint(html) { $('hint').innerHTML = html; }

// =====================================================================
// Main 60 FPS render loop (inference runs separately)
// =====================================================================
const clock = new THREE.Clock();
let fpsFrames = 0, fpsTime = 0;

renderer.setAnimationLoop((_, frame) => frameStep(Math.min(clock.getDelta(), 0.05), frame));

function frameStep(dt, frame) {
  const now = performance.now();

  if (mode === 'camera') {
    updateGyroCamera();                       // rotation only; camera position is fixed
    if (phase === 'setup') anchorVirtual();   // preview follows the view until Start
    if (!hasRVFC && video.currentTime !== lastVideoTime) {   // fallback when rVFC is unavailable
      lastVideoTime = video.currentTime;
      inferVideoFrame();
    }
  } else if (mode === 'ar' && frame) {
    updateHitTest(frame);
    if (phase === 'setup') {
      if (arHitValid) placeOnReticle();
      else car.visible = shadow.visible = false;
    }
    inferXRFrame(frame);
  }

  if (phase === 'play') {
    if (hand.present && now - hand.lastSeen > 250) resetHand();
    updateCar(dt, true);
    updateHUD(now);
  } else if (phase === 'setup') {
    updateCar(dt, false);
  }
  renderer.render(scene, camera);

  fpsFrames++;
  fpsTime += dt;
  if (fpsTime >= 0.5) {
    $('fps').textContent = `${Math.round(fpsFrames / fpsTime)} fps`;
    fpsFrames = 0;
    fpsTime = 0;
  }
}

// =====================================================================
// UI wiring
// =====================================================================
function onResize() {
  W = innerWidth;
  H = innerHeight;
  if (renderer.xr.isPresenting) return;
  renderer.setPixelRatio(pixelRatio());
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
  loadHandTracker();            // preload while you pick a size
  enterSetup();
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

$('goBtn').addEventListener('click', startPlay);
$('sizeBtn').addEventListener('click', enterSetup);

$('sizeSlider').addEventListener('input', e => applySize(parseFloat(e.target.value)));
for (const b of document.querySelectorAll('[data-size]')) {
  b.addEventListener('click', () => applySize(parseFloat(b.dataset.size)));
}

$('arBtn').addEventListener('click', async () => {
  if (xrSession) { xrSession.end(); return; }
  try { await startAR(); } catch (err) { setHint(`AR could not start: ${err.message}`); }
});

async function switchCamera() {
  if (mode !== 'camera') return;
  const btns = document.querySelectorAll('.switch-cam');
  btns.forEach(b => (b.disabled = true));
  facing = facing === 'user' ? 'environment' : 'user';
  try {
    await startCamera();
  } catch (err) {
    facing = facing === 'user' ? 'environment' : 'user';   // revert
    setHint(cameraError(err));
    await startCamera().catch(() => {});
  }
  resetHand();
  // The view now faces the other way: re-anchor the table in front of the new camera
  updateGyroCamera();
  anchorVirtual();
  btns.forEach(b => (b.disabled = false));
}
for (const b of document.querySelectorAll('.switch-cam')) b.addEventListener('click', switchCamera);

$('resetBtn').addEventListener('click', () => {
  if (mode === 'camera') {
    updateGyroCamera();
    anchorVirtual();                                        // re-anchor in front of the current view
  } else if (mode === 'ar') {
    if (arHitValid) placeOnReticle();                       // land where the phone is pointing
    else if (st.hasHome) placeCar(st.homePos, st.homeYaw);  // otherwise back to the last spot
  }
});

// Taps on the HUD shouldn't also count as an AR "select"
for (const el of document.querySelectorAll('#controls, #setup')) {
  el.addEventListener('beforexrselect', e => e.preventDefault());
}

setPhase('intro');
arSupported().then(ok => {
  $('startArBtn').hidden = !ok;
  $('arBtn').hidden = !ok;
});
