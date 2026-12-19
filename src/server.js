'use strict';

/**
 * Modbus TCP simulator server. One TCP listener can host many unit
 * ids (the way a gateway fronts a serial bus), each with its own data
 * store, so client code can be exercised against a whole plant floor
 * without hardware. Fault injection (dropped / exception / delayed
 * responses) exists because client retry logic is exactly the code
 * that never gets tested against a well-behaved device.
 */

const net = require('node:net');
const { TcpFrameDecoder, encodeTcpFrame, buildExceptionPdu, EXCEPTION } = require('./codec');
const { DataStore, executePdu, isWriteFunction } = require('./datastore');

/**
 * options:
 *   units        Map or plain object: unitId -> DataStore
 *                (or { store, readOnly } wrappers)
 *   unknownUnit  'exception' (default, gateway-style 0x0B reply) or
 *                'silent' (drop the frame, like a dead serial device)
 *   delayMs      artificial response delay, for timeout testing
 */
function createModbusServer(options = {}) {
  const units = new Map();
  const addUnit = (id, entry) => {
    const unitId = Number(id);
    if (!Number.isInteger(unitId) || unitId < 1 || unitId > 247) {
      throw new RangeError(`unit id must be an integer in 1..247, got ${id}`);
    }
    if (entry instanceof DataStore) {
      units.set(unitId, { store: entry, readOnly: false });
    } else if (entry && entry.store instanceof DataStore) {
      units.set(unitId, { store: entry.store, readOnly: Boolean(entry.readOnly) });
    } else {
      throw new TypeError(`unit ${id} must be a DataStore or { store, readOnly }`);
    }
  };
  if (options.units instanceof Map) {
    for (const [id, entry] of options.units) addUnit(id, entry);
  } else if (options.units) {
    for (const [id, entry] of Object.entries(options.units)) addUnit(id, entry);
  }
  if (units.size === 0) units.set(1, { store: new DataStore(), readOnly: false });

  const unknownUnit = options.unknownUnit || 'exception';
  if (!['exception', 'silent'].includes(unknownUnit)) {
    throw new RangeError(`unknownUnit must be 'exception' or 'silent', got ${unknownUnit}`);
  }
  const delayMs = options.delayMs || 0;

  const stats = {
    connections: 0,
    requests: 0,
    responses: 0,
    exceptions: 0,
    dropped: 0,
    broadcasts: 0,
    bytesIn: 0,
    bytesOut: 0,
    byFunction: {},
  };

  // Fault-injection counters, consumed as requests arrive.
  const faults = { dropNext: 0, exceptionNext: 0, exceptionCode: EXCEPTION.SERVER_FAILURE };

  const sockets = new Set();

  function handleFrame(frame) {
    // Returns a response PDU, or null for "stay silent".
    const functionCode = frame.pdu.length ? frame.pdu[0] : 0;
    stats.requests++;
    stats.byFunction[functionCode] = (stats.byFunction[functionCode] || 0) + 1;

    if (faults.dropNext > 0) {
      faults.dropNext--;
      stats.dropped++;
      return null;
    }
    if (faults.exceptionNext > 0) {
      faults.exceptionNext--;
      stats.exceptions++;
      return buildExceptionPdu(functionCode, faults.exceptionCode);
    }

    if (frame.unitId === 0) {
      // Broadcast: writes apply to every unit, never answered.
      stats.broadcasts++;
      if (isWriteFunction(functionCode)) {
        for (const unit of units.values()) {
          executePdu(unit.store, frame.pdu, { readOnly: unit.readOnly });
        }
      }
      return null;
    }

    const unit = units.get(frame.unitId);
    if (!unit) {
      if (unknownUnit === 'silent') {
        stats.dropped++;
        return null;
      }
      stats.exceptions++;
      return buildExceptionPdu(functionCode, EXCEPTION.GATEWAY_TARGET_FAILED);
    }

    const response = executePdu(unit.store, frame.pdu, { readOnly: unit.readOnly });
    if (response[0] & 0x80) stats.exceptions++;
    return response;
  }

  const server = net.createServer((socket) => {
    stats.connections++;
    sockets.add(socket);
    const decoder = new TcpFrameDecoder();
    // Chain handling so a delayed response can never overtake an
    // earlier one on the same connection.
    let chain = Promise.resolve();
    socket.on('data', (chunk) => {
      stats.bytesIn += chunk.length;
      let frames;
      try {
        frames = decoder.push(chunk);
      } catch {
        socket.destroy(); // unrecoverable framing error: hang up
        return;
      }
      for (const frame of frames) {
        chain = chain.then(async () => {
          const responsePdu = handleFrame(frame);
          if (!responsePdu) return;
          if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
          if (socket.destroyed) return;
          const out = encodeTcpFrame(frame.transactionId, frame.unitId, responsePdu);
          stats.responses++;
          stats.bytesOut += out.length;
          socket.write(out);
        });
      }
    });
    socket.on('error', () => {});
    socket.on('close', () => sockets.delete(socket));
  });

  return {
    units,
    stats,
    /** Queue fault injection: drop or fail the next n responses. */
    injectFault({ dropNext = 0, exceptionNext = 0, exceptionCode } = {}) {
      faults.dropNext += dropNext;
      faults.exceptionNext += exceptionNext;
      if (exceptionCode !== undefined) faults.exceptionCode = exceptionCode;
    },
    listen(port = 502, host = '127.0.0.1') {
      return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, host, () => {
          server.removeListener('error', reject);
          resolve(server.address());
        });
      });
    },
    address() {
      return server.address();
    },
    close() {
      for (const socket of sockets) socket.destroy();
      return new Promise((resolve) => {
        if (!server.listening) return resolve();
        server.close(() => resolve());
      });
    },
  };
}

module.exports = { createModbusServer };
