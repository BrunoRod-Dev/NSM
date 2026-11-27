import { InputState } from './input-state.js';

// Install before Emscripten captures the callbacks during runtime initialization.
export function installFrameGate(emulator, gate) {
  const original = emulator.initModule;
  emulator.initModule = async function (...args) {
    gate.coreHash = [...new Uint8Array(await crypto.subtle.digest('SHA-256', args[0]))]
      .map(value => value.toString(16).padStart(2, '0')).join('');
    const runtime = window.EJS_Runtime;
    window.EJS_Runtime = options => runtime({
      ...options,
      preMainLoop: () => gate.before(),
      postMainLoop: () => gate.after(),
    });
    try { return original.apply(this, args); }
    finally { window.EJS_Runtime = runtime; }
  };
}

// A batch is a run of frames whose per-seat masks are fixed before it starts.
// Batches can be queued so a peer keeps running while the next one is in flight.
const MAX_QUEUE = 16;

export class FrameGate {
  constructor(onBatch, onError) {
    this.onBatch = onBatch;
    this.onError = onError;
    this.queue = [];
    this.active = null;
    this.remaining = 0;
    this.frame = 0;
    this.current = 0;
    this.elapsedPeak = 0;
    this.elapsedIdle = 0;
  }
  bind(manager) {
    this.manager = manager;
    this.pads = Array.from({ length: 4 }, (_, seat) =>
      new InputState((button, value) => manager.simulateInput(seat, button, value)));
    manager.toggleMainLoop(1);
  }
  applyFrame() {
    const { inputs, frames } = this.active;
    const index = Math.min(this.current, frames - 1);
    for (let seat = 0; seat < 4; seat++) this.pads[seat].update(inputs[seat][index]);
    // Sample the live local mask at the exact frame it will be replayed on.
    this.onFrame?.(this.active.batch, index);
  }
  before() {
    if (!this.manager || !this.active || !this.remaining) return false;
    this.applyFrame();
    this.beforeFrame = this.manager.getFrameNum();
    return true;
  }
  after() {
    if (!this.manager || !this.active || !this.remaining) return;
    const elapsed = this.manager.getFrameNum() - this.beforeFrame;
    // No frame was emulated: leave current/mask untouched so the next tick re-applies
    // the same frame deterministically.
    if (elapsed === 0) { this.elapsedIdle += 1; return; }
    if (elapsed > this.elapsedPeak) this.elapsedPeak = elapsed;
    // Batches assume exactly one emulated frame per main-loop tick. A larger jump
    // would skip per-frame masks and silently desync peers, so stop before that.
    if (elapsed !== 1) {
      this.active = null; this.remaining = 0; this.queue.length = 0;
      this.onError('El emulador avanzó más de un cuadro por ciclo.');
      return;
    }
    this.remaining -= elapsed;
    this.frame += elapsed;
    this.current += elapsed;
    if (!this.remaining || this.current >= this.active.frames) {
      const finished = this.active.batch;
      this.active = null; this.remaining = 0;
      // Start the next queued batch before reporting completion so the emulator
      // never idles on a network round trip.
      this.startNext();
      this.onBatch(finished);
    }
  }
  run(inputs, frames = 4, batch = -1) {
    if (this.queue.length + (this.active ? 1 : 0) >= MAX_QUEUE)
      throw new Error('La cola de lotes de la partida está completa.');
    this.queue.push({ inputs, frames, batch });
    this.startNext();
  }
  startNext() {
    if (this.active || !this.queue.length) return;
    this.active = this.queue.shift();
    this.current = 0;
    this.remaining = this.active.frames;
  }
  stop() {
    this.active = null;
    this.remaining = 0;
    this.queue.length = 0;
    this.current = 0;
  }
  reset() {
    this.stop();
    this.frame = 0;
    this.pads.forEach(pad => { pad.mask = 0; });
    for (let seat = 0; seat < 4; seat++)
      for (let button = 0; button < 16; button++) this.manager.simulateInput(seat, button, 0);
  }
}
