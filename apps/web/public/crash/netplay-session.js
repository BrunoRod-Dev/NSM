import { gameMemory } from './psx-state.js';
import { FrameGate } from './frame-gate.js';

const digest = async data => [...new Uint8Array(await crypto.subtle.digest('SHA-256', data))]
  .map(value => value.toString(16).padStart(2, '0')).join('');
const validMask = value => Number.isInteger(value) && value >= 0 && value <= 65535;
const validBatch = value => Number.isSafeInteger(value) && value >= 0;

const FRAMES = 4;
const MAX_STATE = 32 * 1024 * 1024;
const MAX_CHANGES = 8;
const STALL_TIMEOUT = 30000;
const TRANSFER_TIMEOUT = 45000;
const RESYNC_FLAP_WINDOW = 30000;
const RTT_STEP = 66.7;
const MAX_VIOLATIONS = 5;
const clampDelay = value => Math.max(1, Math.min(4, value));

async function packState(bytes) {
  if (typeof CompressionStream === 'function') {
    try {
      const stream = new Blob([bytes]).stream().pipeThrough(new CompressionStream('deflate-raw'));
      const payload = new Uint8Array(await new Response(stream).arrayBuffer());
      if (payload.length && payload.length < bytes.length) return { payload, compressed: true };
    } catch { /* Fall back to an uncompressed transfer. */ }
  }
  return { payload: bytes, compressed: false };
}

async function unpackState(bytes, compressed, rawSize) {
  if (!(bytes instanceof Uint8Array) || !Number.isSafeInteger(rawSize) || rawSize <= 0 || rawSize > MAX_STATE || bytes.length > MAX_STATE) throw Error('El estado de partida llegó incompleto.');
  if (!compressed) {
    if (bytes.length !== rawSize) throw Error('El estado de partida llegó incompleto.');
    return bytes;
  }
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
  const reader = stream.getReader();
  const raw = new Uint8Array(rawSize);
  let offset = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      // Bound the expansion: never materialize more than the declared snapshot size.
      if (offset + value.length > rawSize) {
        try { await reader.cancel(); } catch { /* Already errored. */ }
        throw Error('El estado comprimido supera el tamaño declarado.');
      }
      raw.set(value, offset);
      offset += value.length;
    }
  } finally {
    try { reader.releaseLock(); } catch { /* Stream already released. */ }
  }
  if (offset !== rawSize) throw Error('El estado de partida llegó incompleto.');
  return raw;
}

export function createNetplay({ host, readMask, status, memory = gameMemory }) {
  const peers = new Map();
  let manager, version, booted = false, stopped = false, syncing = false;
  let epoch = 0, batch = 0, restart = true, guestReady = false, incoming;
  let delay = 2, sentThrough = -1, nextRun = 0, lastWait = 0, waitSince = 0;
  let checking = false, membership = 0;
  let doneChain = Promise.resolve();
  let resyncs = 0, completedFrames = 0, measuredFps = 0;
  let sampleAt = performance.now(), sampledFrames = 0;
  let lastResyncAt = 0, lastPing = 0, localPaused = false;
  let lastSampledMask = 0, lastEntries = 0, peakEntries = 0;
  // Per-seat frame-indexed mask changes. Host seat 0 records locally; peer seats
  // arrive in `done` messages. Guest keeps its own changes in `localChanges`.
  const inputFrames = [new Map(), new Map(), new Map(), new Map()];
  const carryMask = [0, 0, 0, 0];
  const localChanges = new Map();
  const prepared = new Map();
  // Host checkpoints keyed by the batch number they certify, so a late `done`
  // can still be compared after the pipeline moved past the boundary.
  const localCheckpoints = new Map();

  const allReady = () => {
    for (const peer of peers.values()) {
      if (!peer.hello || peer.paused || peer.channel.readyState !== 'open') return false;
    }
    return true;
  };
  const anyPaused = () => {
    for (const peer of peers.values()) if (peer.paused) return true;
    return false;
  };
  const fail = reason => {
    if (stopped) return;
    stopped = true;
    gate.stop();
    incoming = undefined;
    status(reason + ' Volvé a abrir la sala para reconectar.');
    for (const peer of peers.values()) {
      try { if (peer.channel.readyState === 'open') peer.channel.send(JSON.stringify({ type: 'failed', reason })); } catch {}
    }
  };
  const deliver = (peer, value) => {
    if (peer.channel.readyState !== 'open') return false;
    try { peer.channel.send(JSON.stringify(value)); return true; } catch { return false; }
  };
  const deliverAll = value => {
    const text = JSON.stringify(value);
    for (const peer of peers.values()) if (peer.channel.readyState !== 'open') return false;
    for (const peer of peers.values()) {
      try { peer.channel.send(text); } catch { return false; }
    }
    return true;
  };
  const broadcast = value => {
    for (const peer of peers.values()) deliver(peer, value);
  };
  const violation = (peer, reason) => {
    peer.violations = (peer.violations ?? 0) + 1;
    if (peer.violations >= MAX_VIOLATIONS) fail(reason);
  };
  const gate = new FrameGate(finished => { void completed(finished).catch(error => fail(error.message)); }, fail);
  gate.onFrame = (activeBatch, frameIndex) => recordFrame(activeBatch, frameIndex);

  function recordFrame(activeBatch, frameIndex) {
    if (!booted || activeBatch < 0) return;
    const mask = readMask();
    if (mask === lastSampledMask) return;
    lastSampledMask = mask;
    const target = activeBatch + delay;
    const key = target * FRAMES + frameIndex;
    if (host) inputFrames[0].set(key, mask);
    else localChanges.set(key, mask);
  }

  function resetInputs() {
    for (const map of inputFrames) map.clear();
    localChanges.clear();
    prepared.clear();
    carryMask.fill(0);
    lastSampledMask = 0;
    lastEntries = 0;
    peakEntries = 0;
    sentThrough = -1;
    nextRun = 0;
  }

  // Build the per-frame, per-seat masks for a batch and its transition count.
  function buildRun(target) {
    const inputs = [];
    let entries = 0;
    for (let seat = 0; seat < 4; seat++) {
      let previous = carryMask[seat];
      const frames = new Array(FRAMES);
      const map = inputFrames[seat];
      for (let index = 0; index < FRAMES; index++) {
        const key = target * FRAMES + index;
        let mask = previous;
        if (map.has(key)) { mask = map.get(key); map.delete(key); }
        if (mask !== previous) entries++;
        frames[index] = mask;
        previous = mask;
      }
      carryMask[seat] = previous;
      inputs.push(frames);
    }
    return { inputs, entries };
  }

  // Measure the per-frame input transitions of a batch received by the guest.
  function measureRun(inputs) {
    let entries = 0;
    for (let seat = 0; seat < 4; seat++) {
      let previous = carryMask[seat];
      for (let index = 0; index < inputs[seat].length; index++) {
        const mask = inputs[seat][index];
        if (mask !== previous) entries++;
        previous = mask;
      }
      carryMask[seat] = previous;
    }
    return entries;
  }

  function takeLocalChanges(target) {
    const base = target * FRAMES;
    const changes = [];
    for (let index = 0; index < FRAMES; index++) {
      const key = base + index;
      if (localChanges.has(key)) {
        changes.push({ batch: target, frame: index, mask: localChanges.get(key) });
        localChanges.delete(key);
      }
    }
    // Drop anything older than the batch just sent; it can no longer be applied.
    for (const key of localChanges.keys()) if (key < base) localChanges.delete(key);
    return changes;
  }

  // Merge a `done` message's per-frame inputs; validation always runs, but a
  // reordered duplicate only applies if its target run has not been built yet.
  function mergeChanges(seat, peer, msg, apply = true) {
    for (const change of msg.changes) {
      if (!change || !validBatch(change.batch) || !Number.isSafeInteger(change.frame) || change.frame < 0 || change.frame >= FRAMES || !validMask(change.mask)) {
        violation(peer, 'La secuencia de cuadros de la partida no coincide.');
        return false;
      }
      if (change.batch !== msg.batch + delay) continue;
      if (apply) inputFrames[seat].set(change.batch * FRAMES + change.frame, change.mask);
    }
    return true;
  }

  async function completed(finished) {
    if (stopped) return;
    if (!booted) {
      booted = true;
      status(host ? 'Juego preparado. Esperando jugadores…' : 'Juego preparado. Conectando con el anfitrión…');
      return;
    }
    completedFrames += FRAMES;
    const now = performance.now();
    if (now - sampleAt >= 1000) {
      measuredFps = Math.round((completedFrames - sampledFrames) * 1000 / (now - sampleAt));
      sampledFrames = completedFrames; sampleAt = now;
    }
    batch = finished + 1;
    const completedEpoch = epoch;
    // Extract this batch's inputs synchronously: later completions prune older
    // entries, and the boundary digest can let them complete first.
    const guestChanges = host ? null : takeLocalChanges(finished + delay);
    // Reserve the guest's wire order before any await: a slow boundary digest
    // must not let a later `done` overtake an earlier one.
    let resolveDone = null, settled = false;
    if (!host) {
      const pending = new Promise(resolve => { resolveDone = resolve; });
      doneChain = doneChain
        .then(() => pending)
        .then(payload => {
          if (!payload || stopped || payload.epoch !== epoch) return;
          const peer = peers.get(0);
          if (peer) deliver(peer, payload);
        })
        .catch(error => fail(error.message));
    }
    const settleDone = payload => { if (!settled) { settled = true; resolveDone?.(payload); } };
    try {
      let checksum;
      if (batch % 120 === 0) {
        checking = true;
        try { checksum = await digest(memory(manager.getState())); }
        finally { checking = false; }
      } else checksum = undefined;
      if (stopped || epoch !== completedEpoch) return;
      if (host) {
        if (checksum) localCheckpoints.set(batch, checksum);
        checkConsistency();
        advance();
      } else {
        const peer = peers.get(0);
        settleDone(peer ? { type: 'done', epoch: completedEpoch, batch: finished, changes: guestChanges, checksum } : null);
      }
    } finally {
      settleDone(null);
    }
  }

  function checkConsistency() {
    // A resync is already pending: keep the flap guard provisional until it completes.
    if (!host || restart || !localCheckpoints.size) return;
    // Compare each own boundary against whatever the peers already reported,
    // regardless of whether their `done` arrived before or after our digest.
    for (const peer of peers.values()) {
      for (const [checkpoint, local] of localCheckpoints) {
        const remote = peer.checksums.get(checkpoint);
        if (remote && remote !== local) { mismatch(checkpoint, peer); return; }
      }
    }
    const floor = batch - 240;
    if (floor > 0) {
      for (const peer of peers.values()) for (const key of peer.checksums.keys()) if (key < floor) peer.checksums.delete(key);
      for (const key of localCheckpoints.keys()) if (key < floor) localCheckpoints.delete(key);
    }
  }

  function mismatch(checkpoint, peer) {
    // Consume the divergent pair so a re-check of the same boundary is not counted
    // as a second flap; only a genuine divergence after the resync should be.
    if (checkpoint !== undefined) {
      localCheckpoints.delete(checkpoint);
      peer?.checksums.delete(checkpoint);
    }
    const now = performance.now();
    if (lastResyncAt && now - lastResyncAt < RESYNC_FLAP_WINDOW) {
      fail('El núcleo no mantiene la sincronización. Se detuvo para evitar restauraciones continuas.');
      return;
    }
    lastResyncAt = now;
    resyncs++;
    restart = true;
    status('Ajustando la sincronización de los jugadores…');
  }

  function advance() {
    if (!host || stopped || !booted || syncing || checking) return;
    if (gate.remaining) return;
    if (localPaused) return;
    if (!allReady()) return;
    if (restart) { void synchronize().catch(error => fail(error.message)); return; }

    let minAck = Infinity;
    for (const peer of peers.values()) minAck = Math.min(minAck, peer.ack);
    if (!peers.size) minAck = Math.max(sentThrough, batch - 1);
    const upTo = Math.min(batch - 1 + delay, minAck + delay);
    while (sentThrough < upTo) {
      const next = sentThrough + 1;
      const run = buildRun(next);
      prepared.set(next, run);
      if (!deliverAll({ type: 'run', epoch, batch: next, frames: FRAMES, inputs: run.inputs })) {
        prepared.delete(next);
        restart = true; gate.stop();
        return;
      }
      sentThrough = next;
    }
    if (sentThrough < batch) {
      if (!waitSince) waitSince = performance.now();
      return;
    }
    const run = prepared.get(batch);
    if (!run) {
      if (!waitSince) waitSince = performance.now();
      return;
    }
    prepared.delete(batch);
    if (waitSince) { lastWait = Math.round(performance.now() - waitSince); waitSince = 0; }
    lastEntries = run.entries;
    if (run.entries > peakEntries) peakEntries = run.entries;
    gate.run(run.inputs, FRAMES, batch);
  }

  async function synchronize() {
    if (syncing || gate.remaining || !booted || !allReady()) return;
    syncing = true;
    restart = false;
    const generation = membership;
    try {
      epoch++; batch = 0; nextRun = 0;
      localCheckpoints.clear(); waitSince = 0; checking = false;
      delay = computeDelay();
      resetInputs();
      gate.reset();
      const state = manager.getState();
      const save = manager.getSaveFile?.() ?? new Uint8Array();
      // Restore the coordinator too: PCSX normalizes internal execution state
      // on load, so all participants must cross the same restore boundary.
      manager.loadState(state);
      gate.reset();
      const bytes = save.length ? new Uint8Array(state.length + save.length) : state;
      if (save.length) { bytes.set(state); bytes.set(save, state.length); }
      if (!(bytes instanceof Uint8Array) || !bytes.length || bytes.length > MAX_STATE) throw Error('No se pudo guardar el estado compartido.');
      const packed = await packState(bytes);
      const hash = await digest(packed.payload);
      const transferDeadline = performance.now() + TRANSFER_TIMEOUT;
      if (generation !== membership || stopped) return;
      for (const [seat, peer] of peers) {
        peer.ack = -1; peer.checksums.clear();
        if (!deliver(peer, { type: 'snapshot', epoch, k: delay, size: packed.payload.length, rawSize: bytes.length, stateSize: state.length, hash, compressed: packed.compressed, seat })) {
          restart = true; return;
        }
        for (let offset = 0; offset < packed.payload.length; offset += 16384) {
          while (!stopped && peers.get(seat) === peer && peer.channel.readyState === 'open' && peer.channel.bufferedAmount > 262144) {
            if (performance.now() > transferDeadline) throw Error('La transferencia de sincronización tardó demasiado.');
            await new Promise(resolve => setTimeout(resolve, 10));
          }
          if (stopped || generation !== membership || peers.get(seat) !== peer || peer.channel.readyState !== 'open') { restart = true; return; }
          try { peer.channel.send(packed.payload.subarray(offset, offset + 16384)); }
          catch { restart = true; return; }
        }
        if (!deliver(peer, { type: 'restore', epoch, k: delay })) { restart = true; return; }
      }
      if (generation !== membership || stopped) return;
      status(peers.size ? 'Sincronizando la partida con tus amigos…' : 'Juego listo. Podés invitar a tus amigos.');
    } finally { syncing = false; }
    advance();
  }

  function computeDelay() {
    if (!peers.size) return 1;
    const rtts = [...peers.values()].map(peer => peer.rtt).filter(Number.isFinite);
    if (!rtts.length) return 2;
    return clampDelay(Math.ceil(Math.max(...rtts) / RTT_STEP));
  }

  async function receive(seat, peer, data) {
    if (stopped || peers.get(seat) !== peer) return;
    if (data instanceof ArrayBuffer) {
      // Chunks for an abandoned resync are stale; ignore them instead of failing.
      if (!incoming) return;
      if (incoming.offset + data.byteLength > incoming.buffer.length) throw Error('Estado de partida inválido.');
      incoming.buffer.set(new Uint8Array(data), incoming.offset);
      incoming.offset += data.byteLength;
      return;
    }
    const msg = JSON.parse(data);
    if (!msg || typeof msg !== 'object') throw Error('Mensaje de partida inválido.');
    if (msg.type === 'failed') { fail('La partida se detuvo en el otro equipo.'); return; }
    if (msg.type === 'ping') { if (Number.isFinite(msg.at)) deliver(peer, { type: 'pong', at: msg.at }); return; }
    if (msg.type === 'pong') {
      if (Number.isFinite(msg.at)) {
        const rtt = Math.max(0, performance.now() - msg.at);
        peer.rtt = Number.isFinite(peer.rtt) ? peer.rtt * 0.7 + rtt * 0.3 : rtt;
      }
      return;
    }
    if (!host && msg.type === 'hello-request') {
      if (booted) deliver(peer, { type: 'hello', version });
      return;
    }
    if (host && msg.type === 'hello') {
      if (msg.version !== version) throw Error('Las versiones del juego o del emulador no coinciden.');
      if (!peer.hello) { peer.hello = true; restart = true; advance(); }
      return;
    }
    if (host && msg.type === 'paused') { peer.paused = true; return; }
    if (host && msg.type === 'resumed') {
      peer.paused = false;
      restart = true;
      advance();
      return;
    }
    if (!host && msg.type === 'paused') {
      gate.stop();
      status('El anfitrión puso la partida en pausa.');
      return;
    }
    if (!host && msg.type === 'resumed') return;
    // Anything older than the current epoch belongs to an abandoned round.
    if (Number.isSafeInteger(msg.epoch) && msg.epoch < epoch) return;
    if (!booted) return;
    if (!host && msg.type === 'snapshot') {
      if (!Number.isSafeInteger(msg.epoch) || msg.epoch <= epoch) return;
      if (!validBatch(msg.size) || msg.size <= 0 || msg.size > MAX_STATE ||
          !validBatch(msg.stateSize) || msg.stateSize <= 0 ||
          !validBatch(msg.rawSize) || msg.rawSize < msg.stateSize || msg.rawSize > MAX_STATE ||
          typeof msg.hash !== 'string' || typeof msg.compressed !== 'boolean' ||
          (!msg.compressed && msg.size !== msg.rawSize)) throw Error('Estado inicial inválido.');
      gate.stop(); guestReady = false;
      epoch = msg.epoch; batch = 0;
      delay = clampDelay(Number.isInteger(msg.k) ? msg.k : 2);
      resetInputs();
      incoming = { epoch: msg.epoch, buffer: new Uint8Array(msg.size), offset: 0, hash: msg.hash, rawSize: msg.rawSize, stateSize: msg.stateSize, compressed: msg.compressed, deadline: performance.now() + TRANSFER_TIMEOUT };
      status('Recibiendo la partida del anfitrión…');
      return;
    }
    if (!host && msg.type === 'restore') {
      if (msg.epoch !== epoch || !incoming) return;
      if (incoming.offset !== incoming.buffer.length || await digest(incoming.buffer) !== incoming.hash) throw Error('El estado de partida llegó incompleto.');
      if (stopped || peers.get(seat) !== peer) return;
      const raw = await unpackState(incoming.buffer, incoming.compressed, incoming.rawSize);
      const stateBytes = raw.subarray(0, incoming.stateSize);
      const save = raw.subarray(incoming.stateSize);
      if (save.length) {
        manager.FS.writeFile(manager.getSaveFilePath(), save);
        manager.loadSaveFiles();
      }
      manager.loadState(stateBytes);
      incoming = undefined;
      if (Number.isInteger(msg.k)) delay = clampDelay(msg.k);
      gate.reset();
      batch = 0; nextRun = 0;
      guestReady = true;
      status('Partida sincronizada. Tu control corresponde al jugador asignado en la sala.');
      return;
    }
    // Membership changes abandon the in-flight batch; remaining peers may still acknowledge it.
    if (host && restart && msg.type === 'done' && msg.epoch === epoch) return;
    if (host && msg.type === 'done' && msg.epoch === epoch) {
      if (peer.paused) return;
      if (!validBatch(msg.batch) || !Array.isArray(msg.changes) || msg.changes.length > MAX_CHANGES) { violation(peer, 'La secuencia de cuadros de la partida no coincide.'); return; }
      if (msg.batch > sentThrough) { violation(peer, 'La secuencia de cuadros de la partida no coincide.'); return; }
      if (typeof msg.checksum === 'string') peer.checksums.set(msg.batch + 1, msg.checksum);
      if (msg.batch <= peer.ack) {
        // Reordered duplicate: keep its checkpoint and salvage inputs only when
        // their run has not been sent yet.
        if (!mergeChanges(seat, peer, msg, msg.batch + delay > sentThrough)) return;
        checkConsistency();
        return;
      }
      if (!mergeChanges(seat, peer, msg)) return;
      peer.ack = msg.batch;
      peer.violations = 0;
      checkConsistency();
      advance();
      return;
    }
    if (!host && msg.type === 'run' && msg.epoch === epoch) {
      if (!guestReady) return;
      if (!validBatch(msg.batch) || !Number.isInteger(msg.frames) || msg.frames < 1 || msg.frames > 8 ||
          !Array.isArray(msg.inputs) || msg.inputs.length !== 4 ||
          !msg.inputs.every(input => Array.isArray(input) && input.length === msg.frames && input.every(validMask))) { violation(peer, 'La secuencia de cuadros de la partida no coincide.'); return; }
      if (msg.batch < nextRun) return;
      if (msg.batch > nextRun) { violation(peer, 'La secuencia de cuadros de la partida no coincide.'); return; }
      lastEntries = measureRun(msg.inputs);
      if (lastEntries > peakEntries) peakEntries = lastEntries;
      try { gate.run(msg.inputs, msg.frames, msg.batch); }
      catch { violation(peer, 'La secuencia de cuadros de la partida no coincide.'); return; }
      nextRun = msg.batch + 1;
      peer.violations = 0;
      return;
    }
    violation(peer, 'La secuencia de cuadros de la partida no coincide.');
  }

  const timer = setInterval(() => {
    if (stopped || !booted) return;
    const now = performance.now();
    if (incoming && now > incoming.deadline) { incoming = undefined; fail('La recepción de la partida tardó demasiado.'); return; }
    if (now - lastPing >= 2000) {
      lastPing = now;
      for (const peer of peers.values()) if (peer.channel.readyState === 'open') deliver(peer, { type: 'ping', at: now });
    }
    if (host) {
      try {
        for (const peer of peers.values()) {
          if (!peer.hello && !peer.paused && peer.channel.readyState === 'open') deliver(peer, { type: 'hello-request' });
        }
        advance();
      } catch (error) { fail(error.message); }
      // A paused or reconnecting peer must not trip the stall watchdog.
      if (allReady() && !localPaused && waitSince && performance.now() - waitSince > STALL_TIMEOUT) {
        fail('El otro equipo dejó de confirmar cuadros.');
      }
    }
  }, 250);

  return {
    gate,
    start(engine, fingerprint) {
      manager = engine.gameManager;
      version = fingerprint;
      gate.bind(manager);
      gate.run([[0], [0], [0], [0]], 1);
    },
    attach(seat, channel) {
      if (stopped) return;
      const peer = { channel, ack: -1, hello: false, paused: false, violations: 0, checksums: new Map(), rtt: undefined, queue: Promise.resolve() };
      membership++;
      peers.set(seat, peer);
      if (host) restart = true;
      else {
        if (booted) gate.stop();
        epoch = 0; batch = 0; incoming = undefined; guestReady = false;
        resetInputs();
      }
      channel.binaryType = 'arraybuffer';
      channel.onmessage = ({ data }) => {
        peer.queue = peer.queue.then(() => receive(seat, peer, data)).catch(error => fail(error.message));
      };
      channel.onclose = () => {
        if (peers.get(seat) !== peer || stopped) return;
        if (booted) gate.stop();
        membership++;
        peer.paused = false;
        if (host) restart = true;
        else { guestReady = false; incoming = undefined; }
        status('Esperando que el otro jugador reconecte…');
      };
    },
    remove(seat) { membership++; peers.delete(seat); restart = true; if (host) advance(); },
    setVisible(visible) {
      if (stopped) return;
      if (visible === !localPaused) return;
      localPaused = !visible;
      if (!visible) {
        gate.stop();
        broadcast({ type: 'paused' });
      } else {
        broadcast({ type: 'resumed' });
        if (host) { restart = true; advance(); }
      }
    },
    dispose() { stopped = true; incoming = undefined; gate.stop(); clearInterval(timer); },
    summary() {
      const fps = performance.now() - sampleAt > 2000 ? 0 : measuredFps;
      const peer = peers.get(0);
      const rtt = host
        ? (() => { const list = [...peers.values()].map(item => item.rtt).filter(Number.isFinite); return list.length ? Math.round(Math.max(...list)) : 0; })()
        : (Number.isFinite(peer?.rtt) ? Math.round(peer.rtt) : 0);
      const paused = localPaused || anyPaused();
      return 'Avance: ' + fps + ' cuadros/s · Cuadros compartidos: ' + gate.frame + ' · Ronda: ' + epoch +
        ' · k: ' + delay + ' · RTT: ' + rtt + ' ms · Entradas por lote: ' + lastEntries + ' (máx. ' + peakEntries + ')' +
        ' · Resincronizaciones por diferencia: ' + resyncs +
        (host ? ' · Espera del otro equipo: ' + (waitSince ? Math.round(performance.now() - waitSince) : lastWait) + ' ms' : '') +
        (paused ? ' · En pausa' : '') + (stopped ? ' · Detenida' : '');
    },
  };
}
