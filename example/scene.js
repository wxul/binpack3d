import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';

const BIN_GAP = 8;       // spacing between bins along X
export const MAX_LOAD_ORDER_LABELS = 500;

// Unit-cube edges as (x1,y1,z1, x2,y2,z2) with coordinates in {0,1}.
const BOX_EDGES = [
  [0, 0, 0, 1, 0, 0], [0, 1, 0, 1, 1, 0], [0, 0, 1, 1, 0, 1], [0, 1, 1, 1, 1, 1],
  [0, 0, 0, 0, 1, 0], [1, 0, 0, 1, 1, 0], [0, 0, 1, 0, 1, 1], [1, 0, 1, 1, 1, 1],
  [0, 0, 0, 0, 0, 1], [1, 0, 0, 1, 0, 1], [0, 1, 0, 0, 1, 1], [1, 1, 0, 1, 1, 1],
];


/**
 * Create a billboard text sprite sized to fit `text`. The returned sprite has
 * its scale set to (textAspect, 1, 1) so the caller can multiply by a single
 * "label height" scalar to size it in world units without squashing text.
 */
function makeSpriteLabel(text) {
  const fontSize = 32;
  const fontStack = 'ui-monospace, Menlo, monospace';
  const padX = 14;
  const padY = 8;

  // Measure first.
  const measure = document.createElement('canvas').getContext('2d');
  measure.font = `bold ${fontSize}px ${fontStack}`;
  const textWidth = Math.ceil(measure.measureText(text).width);

  const cssW = textWidth + padX * 2;
  const cssH = fontSize + padY * 2;

  const dpr = window.devicePixelRatio || 1;
  const canvas = document.createElement('canvas');
  canvas.width = cssW * dpr;
  canvas.height = cssH * dpr;
  const ctx = canvas.getContext('2d');
  ctx.scale(dpr, dpr);

  // Pill background
  ctx.fillStyle = 'rgba(15, 17, 21, 0.85)';
  const r = 6;
  if (ctx.roundRect) {
    ctx.beginPath();
    ctx.roundRect(0, 0, cssW, cssH, r);
    ctx.fill();
  } else {
    ctx.fillRect(0, 0, cssW, cssH);
  }

  // Text
  ctx.fillStyle = '#ffffff';
  ctx.font = `bold ${fontSize}px ${fontStack}`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(text, cssW / 2, cssH / 2);

  const texture = new THREE.CanvasTexture(canvas);
  texture.anisotropy = 4;
  const mat = new THREE.SpriteMaterial({ map: texture, transparent: true, depthTest: false });
  const sprite = new THREE.Sprite(mat);

  const aspect = cssW / cssH;
  sprite.scale.set(aspect, 1, 1);
  sprite.userData.aspect = aspect;
  return sprite;
}

function setLabelHeight(sprite, height) {
  const aspect = sprite.userData.aspect ?? 2;
  sprite.scale.set(aspect * height, height, 1);
}

/**
 * Mirror of Bin#buildObstacleBoxes — produce the AABB list (corner cubes +
 * user obstacles) for rendering. Kept in sync with src/bin.ts by design.
 */
function obstacleBoxesFor(binInput, bw, bh, bd) {
  const boxes = [];
  const c = binInput.corner ?? 0;
  if (c > 0) {
    const cs = [
      [0, 0, 0],
      [0, 0, bd - c],
      [0, bh - c, bd - c],
      [0, bh - c, 0],
      [bw - c, bh - c, 0],
      [bw - c, 0, 0],
      [bw - c, 0, bd - c],
      [bw - c, bh - c, bd - c],
    ];
    for (const pos of cs) boxes.push({ position: pos, whd: [c, c, c] });
  }
  for (const ob of binInput.obstacles ?? []) {
    boxes.push({ position: ob.position, whd: ob.whd });
  }
  return boxes;
}

function hashColor(seed) {
  let h = 0;
  for (let i = 0; i < seed.length; i++) h = (h * 31 + seed.charCodeAt(i)) >>> 0;
  const hue = h % 360;
  return `hsl(${hue}, 60%, 55%)`;
}

export class Scene {
  constructor(canvas) {
    this.canvas = canvas;
    this.scene = new THREE.Scene();
    this.scene.background = new THREE.Color(0x0a0c12);

    this.camera = new THREE.PerspectiveCamera(45, 1, 0.1, 5000);
    this.camera.position.set(80, 60, 80);

    this.renderer = new THREE.WebGLRenderer({ canvas, antialias: true });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));

    this.controls = new OrbitControls(this.camera, canvas);
    this.controls.enableDamping = true;
    this.controls.dampingFactor = 0.08;
    this.controls.target.set(0, 10, 0);

    const ambient = new THREE.AmbientLight(0xffffff, 0.5);
    const dir = new THREE.DirectionalLight(0xffffff, 0.8);
    dir.position.set(50, 100, 30);
    this.scene.add(ambient, dir);

    // Ground grid for spatial reference
    this.grid = new THREE.GridHelper(400, 80, 0x2a3148, 0x1d2231);
    this.grid.position.y = -0.01;
    this.scene.add(this.grid);

    this.contentGroup = new THREE.Group();
    this.scene.add(this.contentGroup);
    this.labelsGroup = new THREE.Group();
    this.scene.add(this.labelsGroup);

    this.labelsVisible = false;
    this.labelSpecs = [];
    this.dirty = false;
    this.frameHandle = 0;

    this.controls.addEventListener('change', () => this.requestRender());
    window.addEventListener('resize', () => this.onResize());
    this.onResize();
  }

  onResize() {
    const rect = this.canvas.parentElement.getBoundingClientRect();
    this.renderer.setSize(rect.width, rect.height, false);
    this.camera.aspect = rect.width / rect.height;
    this.camera.updateProjectionMatrix();
    this.requestRender();
  }

  requestRender() {
    this.dirty = true;
    if (this.frameHandle) return;
    this.frameHandle = requestAnimationFrame(() => this.tick());
  }

  tick() {
    this.frameHandle = 0;
    this.controls.update();
    if (!this.dirty) return;
    this.dirty = false;
    this.renderer.render(this.scene, this.camera);
  }

  disposeObject(object) {
    object.traverse((child) => {
      if (child.isSprite) {
        // Sprite geometry is shared by every sprite; only dispose its material.
        child.material?.map?.dispose?.();
        child.material?.dispose?.();
        return;
      }
      child.geometry?.dispose?.();
      const materials = Array.isArray(child.material)
        ? child.material
        : child.material
          ? [child.material]
          : [];
      for (const material of materials) {
        material.map?.dispose?.();
        material.dispose?.();
      }
    });
  }

  clear() {
    for (const group of [this.contentGroup, this.labelsGroup]) {
      while (group.children.length) {
        const child = group.children[0];
        group.remove(child);
        this.disposeObject(child);
      }
    }
    this.labelSpecs = [];
  }

  ensureLabels() {
    if (this.labelsGroup.children.length > 0) return;
    for (const spec of this.labelSpecs) {
      const label = makeSpriteLabel(String(spec.loadOrder));
      setLabelHeight(label, spec.height);
      label.position.set(spec.x, spec.y, spec.z);
      this.labelsGroup.add(label);
    }
  }

  setLabelsVisible(visible) {
    this.labelsVisible = visible;
    this.labelsGroup.visible = visible;
    if (visible) this.ensureLabels();
    this.requestRender();
  }

  /**
   * Render the pack result. `binInputs` (optional) is the raw BinInput[] used
   * for the pack — needed to draw injected obstacles (corner cubes, user
   * obstacles), which don't appear in BinResult.fittedItems.
   */
  render(result, binInputs = []) {
    this.clear();
    if (!result || !result.bins || result.bins.length === 0) {
      this.requestRender();
      return;
    }

    // Map BinInput by partno so we can look up corner/obstacles by bin.
    const inputByPartno = new Map();
    for (const bi of binInputs) inputByPartno.set(bi.partno, bi);

    // Layout bins along X with a gap.
    let cursorX = 0;
    let maxExtent = 0;

    for (const bin of result.bins) {
      const [bw, bh, bd] = bin.whd;
      const binInput = inputByPartno.get(bin.partno);

      const binBase = new THREE.Group();
      binBase.position.set(cursorX, 0, -bd / 2);
      this.contentGroup.add(binBase);

      // Bin wireframe
      const wfGeom = new THREE.BoxGeometry(bw, bh, bd);
      const edges = new THREE.EdgesGeometry(wfGeom);
      const lineMat = new THREE.LineBasicMaterial({ color: 0x4f8cff, transparent: true, opacity: 0.65 });
      const wf = new THREE.LineSegments(edges, lineMat);
      wf.position.set(bw / 2, bh / 2, bd / 2);
      binBase.add(wf);
      wfGeom.dispose();

      // Bin label
      const binLabel = makeSpriteLabel(bin.partno);
      const binLabelHeight = Math.max(2, Math.min(bw, bd) * 0.18);
      setLabelHeight(binLabel, binLabelHeight);
      binLabel.position.set(bw / 2, bh + binLabelHeight * 0.8, bd / 2);
      binBase.add(binLabel);

      // Obstacles (corner cubes + user-defined). Drawn in dark grey so they
      // read as "container fixture", not cargo. No label, no outline.
      if (binInput) {
        for (const ob of obstacleBoxesFor(binInput, bw, bh, bd)) {
          const [ow, oh, od] = ob.whd;
          const [ox, oy, oz] = ob.position;
          const obMat = new THREE.MeshLambertMaterial({
            color: '#1a1d24',
            transparent: true,
            opacity: 0.85,
          });
          const obGeom = new THREE.BoxGeometry(ow, oh, od);
          const obMesh = new THREE.Mesh(obGeom, obMat);
          obMesh.position.set(ox + ow / 2, oy + oh / 2, oz + od / 2);
          binBase.add(obMesh);
        }
      }

      // Cargo items. One instanced mesh per bin keeps box draw calls constant
      // regardless of item count; all box outlines share one merged
      // LineSegments geometry per bin.
      const items = bin.fittedItems;
      if (items.length > 0) {
        const cargoGeometry = new THREE.BoxGeometry(1, 1, 1);
        const cargoMaterial = new THREE.MeshLambertMaterial({
          transparent: true,
          opacity: 0.9,
        });
        const cargo = new THREE.InstancedMesh(cargoGeometry, cargoMaterial, items.length);
        cargo.instanceMatrix.setUsage(THREE.StaticDrawUsage);

        const outlinePositions = new Float32Array(items.length * 24 * 3);
        const outlineColors = new Float32Array(items.length * 24 * 3);
        const matrix = new THREE.Matrix4();
        const position = new THREE.Vector3();
        const scale = new THREE.Vector3();
        const quaternion = new THREE.Quaternion();
        const color = new THREE.Color();
        let outlineOffset = 0;
        let instanceIndex = 0;

        for (const item of items) {
          const [iw, ih, id] = item.rotatedWhd;
          const [px, py, pz] = item.position;

          let itemColor = item.color || '#888888';
          if (item.partno && item.partno.startsWith('__group:')) itemColor = hashColor(item.partno);

          position.set(px + iw / 2, py + ih / 2, pz + id / 2);
          scale.set(iw, ih, id);
          matrix.compose(position, quaternion, scale);
          cargo.setMatrixAt(instanceIndex, matrix);
          color.set(itemColor);
          cargo.setColorAt(instanceIndex, color);
          instanceIndex += 1;

          // Outline: 12 unit-box edges, expanded to this item's box and
          // colored red for fragile / yellow for non-stackable cargo.
          const outlineColor = new THREE.Color(
            item.fragile ? 0xff5252 : item.nonStackable ? 0xffcc66 : 0x0a0c12,
          );
          for (const edge of BOX_EDGES) {
            for (let end = 0; end < 2; end++) {
              const ox = end === 0 ? edge[0] : edge[3];
              const oy = end === 0 ? edge[1] : edge[4];
              const oz = end === 0 ? edge[2] : edge[5];
              outlinePositions[outlineOffset] = px + ox * iw;
              outlinePositions[outlineOffset + 1] = py + oy * ih;
              outlinePositions[outlineOffset + 2] = pz + oz * id;
              outlineColors[outlineOffset] = outlineColor.r;
              outlineColors[outlineOffset + 1] = outlineColor.g;
              outlineColors[outlineOffset + 2] = outlineColor.b;
              outlineOffset += 3;
            }
          }

          // Load-order labels are only sprites for the first N items; the
          // UI disables the toggle entirely above this limit.
          if (this.labelSpecs.length < MAX_LOAD_ORDER_LABELS) {
            const lblHeight = Math.max(1.2, Math.min(iw, id) * 0.4);
            this.labelSpecs.push({
              loadOrder: item.loadOrder,
              height: lblHeight,
              // labelsGroup lives at the scene root, so include the bin offset.
              x: cursorX + px + iw / 2,
              y: py + ih + lblHeight * 0.7,
              z: -bd / 2 + pz + id / 2,
            });
          }
        }

        cargo.instanceMatrix.needsUpdate = true;
        if (cargo.instanceColor) cargo.instanceColor.needsUpdate = true;
        cargo.computeBoundingBox?.();
        cargo.computeBoundingSphere?.();
        binBase.add(cargo);

        const outlineGeometry = new THREE.BufferGeometry();
        outlineGeometry.setAttribute('position', new THREE.BufferAttribute(outlinePositions, 3));
        outlineGeometry.setAttribute('color', new THREE.BufferAttribute(outlineColors, 3));
        binBase.add(
          new THREE.LineSegments(
            outlineGeometry,
            new THREE.LineBasicMaterial({ vertexColors: true }),
          ),
        );
      }

      cursorX += bw + BIN_GAP;
      maxExtent = Math.max(maxExtent, bw, bh, bd);
    }

    this.labelsGroup.visible = this.labelsVisible;
    if (this.labelsVisible) this.ensureLabels();
    this.fitCameraToContent(cursorX, maxExtent);
    this.requestRender();
  }

  fitCameraToContent(totalWidth, maxExtent) {
    const dist = Math.max(totalWidth, maxExtent) * 1.4 + 20;
    this.camera.position.set(totalWidth * 0.6, dist * 0.6, dist);
    this.controls.target.set(totalWidth / 2 - BIN_GAP / 2, maxExtent * 0.3, 0);
    this.updateClipPlanes(dist);
    this.controls.update();
  }

  updateClipPlanes(dist) {
    // Large containers (e.g. a 12m one in demo units) sit far beyond the
    // original far=5000 plane, which clips the whole scene to black.
    this.camera.near = Math.max(0.1, dist / 1000);
    this.camera.far = Math.max(5000, dist * 4);
    this.camera.updateProjectionMatrix();
  }

  resetCamera() {
    // Recompute fit based on current content bbox
    const box = new THREE.Box3().setFromObject(this.contentGroup);
    if (box.isEmpty()) {
      this.camera.position.set(80, 60, 80);
      this.controls.target.set(0, 10, 0);
      this.updateClipPlanes(50);
    } else {
      const center = new THREE.Vector3();
      box.getCenter(center);
      const size = new THREE.Vector3();
      box.getSize(size);
      const maxDim = Math.max(size.x, size.y, size.z);
      const dist = maxDim * 1.6 + 20;
      this.camera.position.set(center.x + dist * 0.6, center.y + dist * 0.6, center.z + dist);
      this.controls.target.copy(center);
      this.updateClipPlanes(dist);
    }
    this.controls.update();
    this.requestRender();
  }
}
