/**
 * seating.js
 * Who sits where. The only place that decides it, so that the picture and the
 * sound agree: someone on the left of the table is on the left in your headphones.
 *
 * You always sit at the near edge. The numbers come from the Blender scene
 * (tools/table/set.py prints them): `x`, `y` is the middle of the head, as a part
 * of the picture, and `distance` is in metres from the camera.
 */

const seat = (angle, wide, tall) => ({ pan: Math.cos((angle * Math.PI) / 180) * 0.75, wide, tall });
const at = (x, y, distance) => ({ x, y, distance });

/** In the order in which they are filled: across from you first, then outwards. */
export const SEATS = [
  seat(90, at(0.5, 0.3077, 4.459), at(0.5, 0.3219, 5.399)),
  seat(57, at(0.6704, 0.3157, 4.155), at(0.6661, 0.3358, 5.15)),
  seat(123, at(0.3296, 0.3157, 4.155), at(0.3339, 0.3358, 5.15)),
  seat(24, at(0.8557, 0.3445, 3.338), at(0.8202, 0.3806, 4.482)),
  seat(156, at(0.1443, 0.3445, 3.338), at(0.1798, 0.3806, 4.482)),
  seat(-8, at(0.965, 0.41, 2.9), at(0.9275, 0.4606, 3.638)),
  seat(188, at(0.035, 0.41, 2.9), at(0.0725, 0.4606, 3.638))
];

/** Remembers who has which seat. People keep theirs until they leave. */
export class Seating {
  constructor() {
    this.seats = new Map(); // peerId -> index into SEATS, or null when the table is full
  }

  /** @param {Array<{ peerId: string, isSelf: boolean }>} people */
  update(people) {
    const others = people.filter(({ isSelf }) => !isSelf).map(({ peerId }) => peerId);
    for (const peerId of this.seats.keys()) {
      if (!others.includes(peerId)) this.seats.delete(peerId);
    }
    for (const peerId of others) {
      if (this.seats.get(peerId) == null) this.seats.set(peerId, this._free());
    }
    return this.seats;
  }

  /** @returns {number|null} */
  seatOf(peerId) {
    return this.seats.get(peerId) ?? null;
  }

  /** -1 is left, 1 is right. Whoever has no seat is heard from the middle. */
  panOf(peerId) {
    const index = this.seatOf(peerId);
    return index === null ? 0 : SEATS[index].pan;
  }

  _free() {
    const taken = new Set(this.seats.values());
    const index = SEATS.findIndex((_, i) => !taken.has(i));
    return index < 0 ? null : index;
  }
}
