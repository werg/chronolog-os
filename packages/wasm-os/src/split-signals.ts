// SPDX-License-Identifier: MIT
//! How the frames of seats get from one to another: as live signals of the log, which go over links between the devices where there are some, and through the
//! log's service otherwise. Each is addressed and signed, and nothing of it is stored. What is in a frame is sealed by the seats themselves, and one that is
//! lost they ask for again.

import type { SplitCarrier } from '@chronolog/derivations/split'
import { concatBytes } from './internal/util.ts'
import type { GroupsDesk } from './groups-desk.ts'

/** What fits into a signal on every way, with its seal and signature. */
const PART_BYTES = 8 * 1024
/** u32 number of the frame, u8 which part, u8 of how many. */
const HEAD_BYTES = 6
/** A frame has 48 KiB of text at most, and a little around it. */
const MOST_PARTS = 8
/** Of one sender, frames that lack a part. */
const MOST_OPEN = 32
/** What may wait to be sent. Beyond it frames are lost, and asked for again. */
const MOST_WAITING = 32 * 1024 * 1024

interface Open { readonly parts: (Uint8Array | undefined)[], left: number }

export class SplitSignals {
  readonly #desk: GroupsDesk
  readonly #signal: AbortSignal
  readonly #takers = new Map<(frame: Uint8Array) => void, readonly string[]>()
  /** By the sender and its session: after a restart it counts anew. */
  readonly #open = new Map<string, Map<number, Open>>()
  #number = 0
  #waiting = 0
  #tail: Promise<void> = Promise.resolve()
  #failing = false

  constructor(desk: GroupsDesk, signal: AbortSignal) {
    this.#desk = desk
    this.#signal = signal
  }

  /** Hands on what comes, until the signal. */
  async listen(): Promise<void> {
    const { app, topic } = this.#desk
    for await (const { payload, authorId, session } of app.signals.subscribe({ topics: [topic], signal: this.#signal })) {
      if (!(payload instanceof Uint8Array)) continue
      const from = String(authorId), takers = [...this.#takers].filter(([, seats]) => seats.includes(from))
      if (takers.length === 0) continue
      const frame = this.#joined(`${from}/${session}`, payload)
      if (frame !== null) for (const [take] of takers) take(frame)
    }
  }

  /** The way among these seats. */
  among(seats: readonly string[]): SplitCarrier {
    return {
      send: (to, frame) => { const id = seats[to]; if (id !== undefined) this.#send(id, frame) },
      receive: take => {
        this.#takers.set(take, seats)
        return () => {
          this.#takers.delete(take)
          const still = new Set([...this.#takers.values()].flat())
          for (const key of this.#open.keys()) if (!still.has(key.slice(0, 64))) this.#open.delete(key)
        }
      },
    }
  }

  #send(to: string, frame: Uint8Array): void {
    const count = Math.ceil(frame.length / PART_BYTES)
    if (count > MOST_PARTS || this.#waiting + frame.length > MOST_WAITING || this.#signal.aborted) return
    const number = this.#number++ >>> 0
    this.#waiting += frame.length
    // One after the other: a service passes on so many at a time
    this.#tail = this.#tail.then(async () => {
      try {
        for (let i = 0; i < count && !this.#signal.aborted; i++) {
          const head = new Uint8Array(HEAD_BYTES)
          new DataView(head.buffer).setUint32(0, number)
          head[4] = i
          head[5] = count
          await this.#desk.app.signals.send(this.#desk.topic, concatBytes([head, frame.subarray(i * PART_BYTES, (i + 1) * PART_BYTES)]), { to })
        }
        this.#failing = false
      } catch (error) {
        // Said once, and again after it went well
        if (!this.#failing && !this.#signal.aborted) this.#desk.report('the other seats can\'t be reached', error)
        this.#failing = true
      } finally { this.#waiting -= frame.length }
    })
  }

  /** The frame that `part` was the last missing part of. */
  #joined(from: string, part: Uint8Array): Uint8Array | null {
    if (part.length <= HEAD_BYTES || part.length > HEAD_BYTES + PART_BYTES) return null
    const number = new DataView(part.buffer, part.byteOffset).getUint32(0), at = part[4]!, count = part[5]!, text = part.subarray(HEAD_BYTES)
    if (count < 1 || count > MOST_PARTS || at >= count) return null
    if (count === 1) return text.slice()
    let open = this.#open.get(from)
    if (open === undefined) this.#open.set(from, open = new Map())
    let frame = open.get(number)
    if (frame === undefined) {
      if (open.size >= MOST_OPEN) open.delete(open.keys().next().value!)
      open.set(number, frame = { parts: Array.from({ length: count }, () => undefined), left: count })
    }
    if (frame.parts.length !== count || frame.parts[at] !== undefined) return null
    frame.parts[at] = text.slice()
    frame.left -= 1
    if (frame.left > 0) return null
    open.delete(number)
    return concatBytes(frame.parts as Uint8Array[])
  }
}
