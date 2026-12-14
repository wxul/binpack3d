import {
  ALL_ROTATIONS,
  DEFAULT_NUMBER_OF_DECIMALS,
  NOTUPDOWN_ROTATIONS,
  RotationType,
} from './constants.js';
import type { ItemInput, Vec3 } from './types.js';

function scale(v: number, decimals: number): number {
  return Math.round(v * 10 ** decimals);
}

export class Item {
  readonly partno: string;
  readonly name: string;
  /** Original (unrotated) integer-scaled width, height, depth. */
  private readonly baseWhd: Vec3;
  readonly weight: number; // integer-scaled
  readonly level: number;
  readonly loadbear: number; // integer-scaled
  readonly updown: boolean;
  readonly color: string;
  readonly fragile: boolean;
  readonly nonStackable: boolean;
  readonly group: string | undefined;

  rotationType: RotationType = RotationType.WHD;
  /** integer-scaled position of near-bottom-left corner */
  position: Vec3 = [0, 0, 0];
  /**
   * Internal: true when this Item is a Bin-injected obstacle (from
   * BinInput.corner / BinInput.obstacles), not a user item. Excluded from
   * BinResult.fittedItems and from utilization volume.
   */
  isObstacle = false;
  /**
   * @internal
   * Query stamp used by Bin's spatial index to dedupe hits.
   */
  spatialStamp = 0;

  /** Rotated dimensions for all 6 rotations, computed once on first use. */
  private dimsCache: Vec3[] | null = null;
  private shapeKeyCache: string | null = null;

  constructor(input: ItemInput, numberOfDecimals: number = DEFAULT_NUMBER_OF_DECIMALS) {
    this.partno = input.partno;
    this.name = input.name ?? input.partno;
    this.baseWhd = [
      scale(input.whd[0], numberOfDecimals),
      scale(input.whd[1], numberOfDecimals),
      scale(input.whd[2], numberOfDecimals),
    ];
    this.weight = scale(input.weight, numberOfDecimals);
    this.level = input.level ?? 1;
    this.loadbear = scale(input.loadbear ?? 100, numberOfDecimals);
    this.updown = input.updown ?? true;
    this.color = input.color ?? '#888';
    this.fragile = input.fragile ?? false;
    this.nonStackable = input.nonStackable ?? false;
    this.group = input.group;
  }

  getVolume(): number {
    return this.baseWhd[0] * this.baseWhd[1] * this.baseWhd[2];
  }

  getDimension(): Vec3 {
    if (!this.dimsCache) {
      const [w, h, d] = this.baseWhd;
      this.dimsCache = [
        [w, h, d],
        [h, w, d],
        [h, d, w],
        [d, h, w],
        [d, w, h],
        [w, d, h],
      ];
    }
    return this.dimsCache[this.rotationType];
  }

  /**
   * @internal
   * Key for geometry/rotation options. Two items with the same key have
   * identical candidate geometry, so Bin can share placement-failure
   * memoization between them.
   */
  getShapeKey(): string {
    if (!this.shapeKeyCache) {
      this.shapeKeyCache = `${this.baseWhd[0]},${this.baseWhd[1]},${this.baseWhd[2]},${this.updown ? 1 : 0}`;
    }
    return this.shapeKeyCache;
  }

  getAllowedRotations(): readonly RotationType[] {
    return this.updown ? ALL_ROTATIONS : NOTUPDOWN_ROTATIONS;
  }
}
