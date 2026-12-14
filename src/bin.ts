import {
  Axis,
  DEFAULT_NUMBER_OF_DECIMALS,
  DEFAULT_SUPPORT_SURFACE_RATIO,
} from './constants.js';
import { aabbOverlap, rectIntersect } from './intersect.js';
import { Item } from './item.js';
import type { BinInput, Vec3 } from './types.js';

function scale(v: number, decimals: number): number {
  return Math.round(v * 10 ** decimals);
}

interface ObstacleBox {
  position: Vec3;
  whd: Vec3;
  label: string;
}

/**
 * Monotonic counter shared by all bins. Spatial queries stamp items to dedupe
 * cell hits; a module-level counter keeps stamps unique even when the same
 * Item instance is packed into multiple bins (distributeItems=false).
 */
let nextSpatialStamp = 0;

/** Bound the placement-failure memo for pathological many-shape inputs. */
const MAX_CACHED_INFEASIBLE_PIVOTS = 200_000;

interface SpatialGrid {
  cellSize: number;
  nx: number;
  ny: number;
  nz: number;
  cells: (Item[] | undefined)[];
}

export class Bin {
  readonly partno: string;
  readonly whd: Vec3;
  readonly maxWeight: number;
  readonly fixPoint: boolean;
  readonly checkStable: boolean;
  readonly supportSurfaceRatio: number;
  readonly putType: 1 | 2;
  readonly corner: number; // integer-scaled

  /** Integer-scaled, validated obstacle AABBs (corner cubes + user obstacles). */
  private readonly obstacleBoxes: readonly ObstacleBox[];
  private obstaclesInjected = false;

  // --- Spatial acceleration (internal implementation details) ---
  private grid: SpatialGrid | null = null;
  private spatialTargetItemCount = 1024;
  private indexedItemCount = 0;
  private totalWeightCache = 0;
  private fragileItems: Item[] = [];
  private itemsByTop = new Map<number, Item[]>();
  /**
   * shapeKey -> pivot keys where every allowed rotation is guaranteed to
   * overlap an existing item or leave the bin. Placements only add blockers,
   * so those pivots stay infeasible until the bin contents are rolled back.
   */
  private infeasiblePivots = new Map<string, Set<string>>();
  private infeasiblePivotCount = 0;

  items: Item[] = [];
  unfittedInBin: Item[] = [];

  constructor(input: BinInput, numberOfDecimals: number = DEFAULT_NUMBER_OF_DECIMALS) {
    this.partno = input.partno;
    this.whd = [
      scale(input.whd[0], numberOfDecimals),
      scale(input.whd[1], numberOfDecimals),
      scale(input.whd[2], numberOfDecimals),
    ];
    this.maxWeight = scale(input.maxWeight, numberOfDecimals);
    this.fixPoint = input.fixPoint ?? true;
    this.checkStable = input.checkStable ?? true;
    this.supportSurfaceRatio = input.supportSurfaceRatio ?? DEFAULT_SUPPORT_SURFACE_RATIO;
    this.putType = input.putType ?? 1;
    this.corner = scale(input.corner ?? 0, numberOfDecimals);

    this.obstacleBoxes = this.buildObstacleBoxes(input, numberOfDecimals);
    this.prepareSpatialIndex(1024);
  }

  /**
   * @internal
   * Rebuild the spatial index for the current contents, sizing the grid for
   * about `expectedItemCount` items. `pack()` calls this once per bin; direct
   * Bin users driving `putItem` themselves normally don't need to.
   */
  prepareSpatialIndex(expectedItemCount: number): void {
    this.spatialTargetItemCount = Math.max(1, expectedItemCount);
    const volume = this.getVolume();
    const target = this.spatialTargetItemCount;

    const MAX_CELLS = 2_000_000;
    let cellSize = Math.max(1, Math.round(Math.cbrt(volume / target)));
    // Ensure the cell count stays bounded even for pathological inputs.
    const minCellForCap = Math.max(1, Math.ceil(Math.cbrt(volume / MAX_CELLS)));
    if (cellSize < minCellForCap) cellSize = minCellForCap;
    const cellCount = (cs: number) =>
      Math.max(1, Math.ceil(this.whd[0] / cs)) *
      Math.max(1, Math.ceil(this.whd[1] / cs)) *
      Math.max(1, Math.ceil(this.whd[2] / cs));
    while (cellCount(cellSize) > MAX_CELLS) cellSize += 1;

    const nx = Math.max(1, Math.ceil(this.whd[0] / cellSize));
    const ny = Math.max(1, Math.ceil(this.whd[1] / cellSize));
    const nz = Math.max(1, Math.ceil(this.whd[2] / cellSize));
    this.grid = { cellSize, nx, ny, nz, cells: new Array(nx * ny * nz) };

    this.indexedItemCount = 0;
    this.totalWeightCache = 0;
    this.fragileItems = [];
    this.itemsByTop = new Map();
    this.infeasiblePivots = new Map();
    this.infeasiblePivotCount = 0;
    for (const it of this.items) this.indexItem(it);
  }

  /**
   * @internal
   * Rebuild all derived state after `bin.items` was replaced or rolled back.
   */
  rebuildSpatialIndex(): void {
    this.prepareSpatialIndex(this.spatialTargetItemCount);
  }

  private ensureSpatialIndex(): void {
    if (this.indexedItemCount !== this.items.length) this.rebuildSpatialIndex();
  }

  private cellRange(
    p: number,
    dim: number,
    limit: number,
    cellSize: number,
  ): [number, number] {
    const lo = Math.max(0, Math.floor(p / cellSize));
    const hi = Math.min(limit - 1, Math.ceil((p + dim) / cellSize) - 1);
    return [lo, Math.max(lo, hi)];
  }

  private indexItem(item: Item): void {
    const d = item.getDimension();
    this.indexedItemCount += 1;
    this.totalWeightCache += item.weight;

    if (item.fragile || item.nonStackable) this.fragileItems.push(item);

    const top = item.position[Axis.HEIGHT] + d[Axis.HEIGHT];
    let topList = this.itemsByTop.get(top);
    if (!topList) {
      topList = [];
      this.itemsByTop.set(top, topList);
    }
    topList.push(item);

    const g = this.grid;
    if (!g) return;
    const [x0, x1] = this.cellRange(item.position[0], d[0], g.nx, g.cellSize);
    const [y0, y1] = this.cellRange(item.position[1], d[1], g.ny, g.cellSize);
    const [z0, z1] = this.cellRange(item.position[2], d[2], g.nz, g.cellSize);
    for (let x = x0; x <= x1; x++) {
      for (let y = y0; y <= y1; y++) {
        const base = (x * g.ny + y) * g.nz;
        for (let z = z0; z <= z1; z++) {
          const idx = base + z;
          let cell = g.cells[idx];
          if (!cell) {
            cell = [];
            g.cells[idx] = cell;
          }
          cell.push(item);
        }
      }
    }
  }

  /**
   * Visit each indexed item whose AABB may intersect the query box, deduped
   * across grid cells, until `visit` returns true. `visit` is responsible for
   * the exact intersection test.
   */
  private someInBox(
    x0: number,
    y0: number,
    z0: number,
    x1: number,
    y1: number,
    z1: number,
    visit: (item: Item) => boolean,
  ): boolean {
    const g = this.grid;
    if (!g) {
      return this.items.some((it) => {
        const d = it.getDimension();
        const intersects =
          it.position[0] < x1 &&
          it.position[0] + d[0] > x0 &&
          it.position[1] < y1 &&
          it.position[1] + d[1] > y0 &&
          it.position[2] < z1 &&
          it.position[2] + d[2] > z0;
        return intersects && visit(it);
      });
    }
    const [gx0, gx1] = this.cellRange(x0, x1 - x0, g.nx, g.cellSize);
    const [gy0, gy1] = this.cellRange(y0, y1 - y0, g.ny, g.cellSize);
    const [gz0, gz1] = this.cellRange(z0, z1 - z0, g.nz, g.cellSize);
    const stamp = ++nextSpatialStamp;
    for (let x = gx0; x <= gx1; x++) {
      for (let y = gy0; y <= gy1; y++) {
        const base = (x * g.ny + y) * g.nz;
        for (let z = gz0; z <= gz1; z++) {
          const cell = g.cells[base + z];
          if (!cell) continue;
          for (const it of cell) {
            if (it.spatialStamp === stamp) continue;
            it.spatialStamp = stamp;
            if (visit(it)) return true;
          }
        }
      }
    }
    return false;
  }

  /**
   * Combine corner-cube AABBs and user-provided obstacle AABBs into a single
   * validated list. Throws on out-of-bounds, oversized corner, or any AABB
   * overlap between obstacles (touching faces are allowed).
   */
  private buildObstacleBoxes(
    input: BinInput,
    numberOfDecimals: number,
  ): readonly ObstacleBox[] {
    const boxes: ObstacleBox[] = [];

    if ((input.corner ?? 0) < 0) {
      throw new Error(`Bin "${this.partno}": corner must be >= 0`);
    }

    if (this.corner > 0) {
      const minDim = Math.min(this.whd[0], this.whd[1], this.whd[2]);
      if (this.corner * 2 > minDim) {
        throw new Error(
          `Bin "${this.partno}": corner*2 (${this.corner * 2}) exceeds smallest bin dimension (${minDim})`,
        );
      }
      const c = this.corner;
      const [w, h, d] = this.whd;
      const cornerPositions: Vec3[] = [
        [0, 0, 0],
        [0, 0, d - c],
        [0, h - c, d - c],
        [0, h - c, 0],
        [w - c, h - c, 0],
        [w - c, 0, 0],
        [w - c, 0, d - c],
        [w - c, h - c, d - c],
      ];
      for (let i = 0; i < 8; i++) {
        boxes.push({ position: cornerPositions[i], whd: [c, c, c], label: `corner${i}` });
      }
    }

    const userObstacles = input.obstacles ?? [];
    for (let i = 0; i < userObstacles.length; i++) {
      const o = userObstacles[i];
      const pos: Vec3 = [
        scale(o.position[0], numberOfDecimals),
        scale(o.position[1], numberOfDecimals),
        scale(o.position[2], numberOfDecimals),
      ];
      const dim: Vec3 = [
        scale(o.whd[0], numberOfDecimals),
        scale(o.whd[1], numberOfDecimals),
        scale(o.whd[2], numberOfDecimals),
      ];
      if (dim[0] <= 0 || dim[1] <= 0 || dim[2] <= 0) {
        throw new Error(`Bin "${this.partno}": obstacle[${i}] has non-positive dimension`);
      }
      if (
        pos[0] < 0 ||
        pos[1] < 0 ||
        pos[2] < 0 ||
        pos[0] + dim[0] > this.whd[0] ||
        pos[1] + dim[1] > this.whd[1] ||
        pos[2] + dim[2] > this.whd[2]
      ) {
        throw new Error(
          `Bin "${this.partno}": obstacle[${i}] at ${JSON.stringify(o.position)} size ${JSON.stringify(o.whd)} extends outside bin bounds`,
        );
      }
      boxes.push({ position: pos, whd: dim, label: `obstacle${i}` });
    }

    for (let i = 0; i < boxes.length; i++) {
      for (let j = i + 1; j < boxes.length; j++) {
        if (aabbOverlap(boxes[i].position, boxes[i].whd, boxes[j].position, boxes[j].whd)) {
          throw new Error(
            `Bin "${this.partno}": ${boxes[i].label} overlaps ${boxes[j].label}`,
          );
        }
      }
    }

    return boxes;
  }

  /**
   * Push corner-cube and user-obstacle items into `this.items` so subsequent
   * placements see them as AABB blockers. Idempotent: a second call is a no-op.
   * Normally called once per bin by the packer; calling from user code is fine
   * but only matters if `putItem` is being driven directly.
   */
  injectObstacles(): void {
    if (this.obstaclesInjected) return;
    this.obstaclesInjected = true;
    for (const box of this.obstacleBoxes) {
      const it = new Item(
        {
          partno: `${this.partno}-${box.label}`,
          name: box.label,
          // Already integer-scaled — pass 0 decimals to avoid re-scaling.
          whd: box.whd,
          weight: 0,
          loadbear: 0,
          updown: true,
          color: '#000000',
        },
        0,
      );
      it.position = box.position;
      it.isObstacle = true;
      this.items.push(it);
      this.indexItem(it);
    }
  }

  getVolume(): number {
    return this.whd[0] * this.whd[1] * this.whd[2];
  }

  getTotalWeight(): number {
    this.ensureSpatialIndex();
    return this.totalWeightCache;
  }

  /**
   * Attempt to place `item` at `pivot`. Tries all allowed rotations and picks
   * the one with the best fit score instead of the first that fits — keeps
   * results stable under input dim permutations (e.g. flipping a row's
   * L/W/H labels) and improves packing density on regular cargo.
   * Mutates item on success. Returns true if placed.
   */
  putItem(item: Item, pivot: Vec3): boolean {
    this.ensureSpatialIndex();

    const originalPosition = item.position;
    const originalRotation = item.rotationType;

    const shapeKey = item.getShapeKey();
    const pivotKey = `${pivot[0]},${pivot[1]},${pivot[2]}`;
    if (this.infeasiblePivots.get(shapeKey)?.has(pivotKey)) return false;

    let bestRotation: number | null = null;
    let bestPosition: Vec3 | null = null;
    let bestScore = -Infinity;
    let passedGeometry = false;
    const totalWeight = this.totalWeightCache;

    for (const rot of item.getAllowedRotations()) {
      item.rotationType = rot;
      item.position = pivot;
      const dim = item.getDimension();

      // (1) Fits inside bin bounds
      if (
        this.whd[0] < pivot[0] + dim[0] ||
        this.whd[1] < pivot[1] + dim[1] ||
        this.whd[2] < pivot[2] + dim[2]
      ) continue;

      // (2) No AABB overlap with placed items
      const overlaps = this.someInBox(
        pivot[0],
        pivot[1],
        pivot[2],
        pivot[0] + dim[0],
        pivot[1] + dim[1],
        pivot[2] + dim[2],
        (placed) => aabbOverlap(placed.position, placed.getDimension(), pivot, dim),
      );
      if (overlaps) continue;
      passedGeometry = true;

      // (3) Total weight gate
      if (totalWeight + item.weight > this.maxWeight) continue;

      // (4) Fragile / nonStackable: nothing can stack on top of a fragile/nonStack item.
      // Check is before settle, so we use the trial pivot Y.
      let blocked = false;
      for (const placed of this.fragileItems) {
        const placedTop = placed.position[Axis.HEIGHT] + placed.getDimension()[Axis.HEIGHT];
        if (pivot[Axis.HEIGHT] < placedTop) continue;
        // Footprints overlap on W×D plane?
        if (
          rectIntersect(
            placed.position,
            placed.getDimension(),
            pivot,
            dim,
            Axis.WIDTH,
            Axis.DEPTH,
          )
        ) {
          blocked = true;
          break;
        }
      }
      if (blocked) continue;

      // (5) Loadbear: each item directly under the new item's footprint must support its weight.
      const topItems = this.itemsByTop.get(pivot[Axis.HEIGHT]);
      const underloaded = topItems
        ? topItems.some((placed) => {
            if (
              !rectIntersect(
                placed.position,
                placed.getDimension(),
                pivot,
                dim,
                Axis.WIDTH,
                Axis.DEPTH,
              )
            )
              return false;
            return placed.loadbear < item.weight;
          })
        : false;
      if (underloaded) continue;

      // (6) fixPoint: slide item toward -HEIGHT, then -WIDTH, then -DEPTH to contact.
      if (this.fixPoint) {
        this.settle(item, dim);
      }

      // (7) checkStable: requires fixPoint to be active.
      if (this.fixPoint && this.checkStable && !this.isStable(item)) continue;

      // (8) Score this rotation. The integer-grid fill ratio per axis is
      //   fill_axis = floor(avail / dim) * dim / avail
      // — i.e. how much of the still-reachable space along that axis this
      // rotation tiles cleanly. We multiply the three (rather than summing)
      // to reward rotations that balance fit across ALL axes; a sum can be
      // dominated by one axis hitting 1.0 while the others waste space.
      // This matches the heuristic used by olragon/binpackingjs.
      const px = item.position[0];
      const py = item.position[1];
      const pz = item.position[2];
      const availW = this.whd[0] - px;
      const availH = this.whd[1] - py;
      const availD = this.whd[2] - pz;
      const fillW = availW > 0 ? (Math.floor(availW / dim[0]) * dim[0]) / availW : 0;
      const fillH = availH > 0 ? (Math.floor(availH / dim[1]) * dim[1]) / availH : 0;
      const fillD = availD > 0 ? (Math.floor(availD / dim[2]) * dim[2]) / availD : 0;
      // Tiebreaker: prefer the rotation that lands lowest (gravity-stable).
      const settledHeight = py + dim[1];
      const score = fillW * fillH * fillD - settledHeight * 1e-9;

      if (score > bestScore) {
        bestScore = score;
        bestRotation = rot;
        bestPosition = [px, py, pz];
      }
    }

    if (bestRotation !== null && bestPosition !== null) {
      item.rotationType = bestRotation;
      item.position = bestPosition;
      this.items.push(item);
      this.indexItem(item);
      return true;
    }

    item.position = originalPosition;
    item.rotationType = originalRotation;
    // If every allowed rotation failed bounds/overlap, this pivot can never
    // work for this shape: later placements only add more blockers.
    if (
      !passedGeometry &&
      this.infeasiblePivotCount < MAX_CACHED_INFEASIBLE_PIVOTS
    ) {
      let set = this.infeasiblePivots.get(shapeKey);
      if (!set) {
        set = new Set();
        this.infeasiblePivots.set(shapeKey, set);
      }
      if (!set.has(pivotKey)) {
        set.add(pivotKey);
        this.infeasiblePivotCount += 1;
      }
    }
    return false;
  }

  /** Pull item toward -HEIGHT, then -WIDTH, then -DEPTH, stopping at first contact. */
  private settle(item: Item, dim: Vec3): void {
    const [w, h, d] = dim;
    let x = item.position[0];
    let y = item.position[1];
    let z = item.position[2];

    // The unit-step version of this loop scans every item for every integer
    // position; instead jump straight to the highest blocker face below.
    if (y > 0) {
      let resting = 0;
      this.someInBox(x, 0, z, x + w, y, z + d, (p) => {
        const pd = p.getDimension();
        if (rectIntersect(p.position, pd, [x, y, z], dim, Axis.WIDTH, Axis.DEPTH)) {
          const top = p.position[Axis.HEIGHT] + pd[Axis.HEIGHT];
          if (top <= y && top > resting) resting = top;
        }
        return false;
      });
      y = resting;
    }
    if (x > 0) {
      let resting = 0;
      this.someInBox(0, y, z, x, y + h, z + d, (p) => {
        const pd = p.getDimension();
        if (rectIntersect(p.position, pd, [x, y, z], dim, Axis.HEIGHT, Axis.DEPTH)) {
          const right = p.position[Axis.WIDTH] + pd[Axis.WIDTH];
          if (right <= x && right > resting) resting = right;
        }
        return false;
      });
      x = resting;
    }
    if (z > 0) {
      let resting = 0;
      this.someInBox(x, y, 0, x + w, y + h, z, (p) => {
        const pd = p.getDimension();
        if (rectIntersect(p.position, pd, [x, y, z], dim, Axis.WIDTH, Axis.HEIGHT)) {
          const front = p.position[Axis.DEPTH] + pd[Axis.DEPTH];
          if (front <= z && front > resting) resting = front;
        }
        return false;
      });
      z = resting;
    }
    item.position = [x, y, z];
  }

  /** True if the four bottom corners are each supported or the supported area ratio is met. */
  private isStable(item: Item): boolean {
    const dim = item.getDimension();
    const y = item.position[Axis.HEIGHT];
    if (y === 0) return true;

    // Items whose top face is at this item's bottom face. Obstacles are
    // excluded — they're container fixtures (corner cubes, chamfer steps),
    // not cargo, and don't bear load. This forces items to be supported by
    // real items below them; overhangs into the obstacle region still pass
    // as long as enough of the item's footprint sits over real supports
    // (4 corners or the support-area ratio).
    const supports = (this.itemsByTop.get(y) ?? []).filter(
      (p) => p !== item && !p.isObstacle,
    );

    const x0 = item.position[Axis.WIDTH];
    const z0 = item.position[Axis.DEPTH];
    const corners: Vec3[] = [
      [x0, y, z0],
      [x0 + dim[0], y, z0],
      [x0, y, z0 + dim[2]],
      [x0 + dim[0], y, z0 + dim[2]],
    ];

    const cornerSupported = (c: Vec3) =>
      supports.some((p) => {
        const pd = p.getDimension();
        return (
          c[0] >= p.position[0] &&
          c[0] <= p.position[0] + pd[0] &&
          c[2] >= p.position[2] &&
          c[2] <= p.position[2] + pd[2]
        );
      });

    if (corners.every(cornerSupported)) return true;

    // Fall back to support-area ratio.
    let supportedArea = 0;
    for (const p of supports) {
      const pd = p.getDimension();
      const ox = Math.max(
        0,
        Math.min(x0 + dim[0], p.position[0] + pd[0]) - Math.max(x0, p.position[0]),
      );
      const oz = Math.max(
        0,
        Math.min(z0 + dim[2], p.position[2] + pd[2]) - Math.max(z0, p.position[2]),
      );
      supportedArea += ox * oz;
    }
    const itemArea = dim[0] * dim[2];
    return supportedArea / itemArea >= this.supportSurfaceRatio;
  }

  /**
   * Quadrant weight % [FL, FR, BL, BR] in the WIDTH×DEPTH plane.
   * Front (F) = low-WIDTH half. Left (L) = low-DEPTH half.
   * Weight is distributed by the fraction of each item's footprint in each quadrant.
   */
  gravityCenter(): readonly [number, number, number, number] {
    const total = this.getTotalWeight();
    if (total === 0) return [0, 0, 0, 0] as const;

    const midW = this.whd[Axis.WIDTH] / 2;
    const midD = this.whd[Axis.DEPTH] / 2;

    // q[0]=FL, q[1]=FR, q[2]=BL, q[3]=BR
    const q: [number, number, number, number] = [0, 0, 0, 0];

    for (const it of this.items) {
      const d = it.getDimension();
      const x0 = it.position[Axis.WIDTH];
      const x1 = x0 + d[Axis.WIDTH];
      const z0 = it.position[Axis.DEPTH];
      const z1 = z0 + d[Axis.DEPTH];
      const itemFootprint = d[Axis.WIDTH] * d[Axis.DEPTH];
      if (itemFootprint === 0) continue;

      // Overlap with each of the 4 quadrants: [0..midW] x [0..midD], etc.
      const quadrantBounds: [number, number, number, number][] = [
        [0, midW, 0, midD],    // FL: front (low W) + left (low D)
        [0, midW, midD, this.whd[Axis.DEPTH]],  // FR: front (low W) + right (high D)
        [midW, this.whd[Axis.WIDTH], 0, midD],  // BL: back (high W) + left (low D)
        [midW, this.whd[Axis.WIDTH], midD, this.whd[Axis.DEPTH]], // BR
      ];

      for (let qi = 0; qi < 4; qi++) {
        const [qx0, qx1, qz0, qz1] = quadrantBounds[qi];
        const overlapW = Math.max(0, Math.min(x1, qx1) - Math.max(x0, qx0));
        const overlapD = Math.max(0, Math.min(z1, qz1) - Math.max(z0, qz0));
        const fraction = (overlapW * overlapD) / itemFootprint;
        q[qi] += it.weight * fraction;
      }
    }

    return [
      (q[0] / total) * 100,
      (q[1] / total) * 100,
      (q[2] / total) * 100,
      (q[3] / total) * 100,
    ] as const;
  }
}
