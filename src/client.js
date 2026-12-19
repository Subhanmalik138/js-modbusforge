'use strict';

/**
 * Modbus TCP client. Requests are serialized (one outstanding at a
 * time, the way most field devices behave), matched by transaction id,
 * and retried on timeout with a fresh connection if the old one died.
 * Exception responses surface as ModbusException with the device code.
 */

const net = require('node:net');
const {
  FC,
  TcpFrameDecoder,
  encodeTcpFrame,
  buildReadRequest,
  buildWriteSingleCoil,
  buildWriteSingleRegister,
  buildWriteMultipleCoils,
  buildWriteMultipleRegisters,
  buildDiagnostics,
  parseResponsePdu,
  unpackBits,
} = require('./codec');
const { registerCount, decodeTyped, encodeTyped } = require('./typed');

class TimeoutError extends Error {
  constructor(message) {
    super(message);
    this.name = 'TimeoutError';
  }
}

class ModbusClient {
  /**
   * options: { host, port, unitId = 1, timeoutMs = 2000, retries = 0 }
   * retries applies to timeouts / dead sockets, never to Modbus
   * exception responses (the device answered; retrying is pointless).
   */
  constructor(options = {}) {
    this.host = options.host || '127.0.0.1';
    this.port = options.port === undefined ? 502 : options.port;
    this.unitId = options.unitId === undefined ? 1 : options.unitId;
    this.timeoutMs = options.timeoutMs === undefined ? 2000 : options.timeoutMs;
    this.retries = options.retries || 0;
    this.socket = null;
    this.decoder = null;
    this.pending = null; // { transactionId, resolve, reject, timer }
    this.queue = Promise.resolve();
    this.nextTransactionId = 1;
  }

  connect() {
    if (this.socket && !this.socket.destroyed) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const socket = net.createConnection(this.port, this.host);
      this.socket = socket;
      this.decoder = new TcpFrameDecoder();
      const onError = (err) => {
        socket.removeListener('connect', onConnect);
        reject(err);
      };
      const onConnect = () => {
        socket.removeListener('error', onError);
        socket.on('error', (err) => this.failPending(err));
        resolve();
      };
      socket.once('error', onError);
      socket.once('connect', onConnect);
      socket.on('data', (chunk) => this.onData(chunk));
      socket.on('close', () => {
        // Only the current socket may fail the pending request: after a
        // retry reconnects, the old socket's close event arrives late
        // and must not reject the new connection's exchange.
        if (this.socket === socket) {
          this.socket = null;
          this.failPending(new Error('connection closed'));
        }
      });
    });
  }

  close() {
    if (this.socket) this.socket.destroy();
    this.socket = null;
  }

  failPending(err) {
    if (!this.pending) return;
    const pending = this.pending;
    this.pending = null;
    clearTimeout(pending.timer);
    pending.reject(err);
  }

  onData(chunk) {
    let frames;
    try {
      frames = this.decoder.push(chunk);
    } catch (err) {
      this.failPending(err);
      this.close();
      return;
    }
    for (const frame of frames) {
      if (!this.pending) continue; // stray/late response: ignore
      if (frame.transactionId !== this.pending.transactionId) continue;
      const pending = this.pending;
      this.pending = null;
      clearTimeout(pending.timer);
      pending.resolve(frame);
    }
  }

  /** Send one PDU and return the parsed response, with retry policy. */
  request(pdu, options = {}) {
    const unitId = options.unitId === undefined ? this.unitId : options.unitId;
    const run = async () => {
      let lastError;
      for (let attempt = 0; attempt <= this.retries; attempt++) {
        try {
          await this.connect();
          const frame = await this.exchange(pdu, unitId);
          return parseResponsePdu(frame.pdu, pdu[0]);
        } catch (err) {
          lastError = err;
          if (err.name === 'ModbusException') throw err; // device answered
          if (attempt < this.retries) this.close(); // force a fresh socket
        }
      }
      throw lastError;
    };
    // Serialize: chain onto the previous request whatever its outcome.
    const result = this.queue.then(run, run);
    this.queue = result.catch(() => {});
    return result;
  }

  exchange(pdu, unitId) {
    return new Promise((resolve, reject) => {
      const transactionId = this.nextTransactionId;
      this.nextTransactionId = (this.nextTransactionId + 1) & 0xffff;
      const timer = setTimeout(() => {
        if (this.pending && this.pending.transactionId === transactionId) {
          this.pending = null;
        }
        reject(new TimeoutError(
          `no response from ${this.host}:${this.port} unit ${unitId} within ${this.timeoutMs} ms`,
        ));
      }, this.timeoutMs);
      this.pending = { transactionId, resolve, reject, timer };
      this.socket.write(encodeTcpFrame(transactionId, unitId, pdu), (err) => {
        if (err) this.failPending(err);
      });
    });
  }

  async readBits(functionCode, address, count, options) {
    const res = await this.request(buildReadRequest(functionCode, address, count), options);
    return unpackBits(res.packed, count);
  }

  readCoils(address, count, options) {
    return this.readBits(FC.READ_COILS, address, count, options);
  }

  readDiscreteInputs(address, count, options) {
    return this.readBits(FC.READ_DISCRETE_INPUTS, address, count, options);
  }

  async readRegisters(functionCode, address, count, options) {
    const res = await this.request(buildReadRequest(functionCode, address, count), options);
    if (res.registers.length !== count) {
      throw new Error(`expected ${count} registers, device returned ${res.registers.length}`);
    }
    return res.registers;
  }

  readHoldingRegisters(address, count, options) {
    return this.readRegisters(FC.READ_HOLDING_REGISTERS, address, count, options);
  }

  readInputRegisters(address, count, options) {
    return this.readRegisters(FC.READ_INPUT_REGISTERS, address, count, options);
  }

  async writeSingleCoil(address, value, options) {
    const res = await this.request(buildWriteSingleCoil(address, value), options);
    if (res.address !== address || res.value !== Boolean(value)) {
      throw new Error('write-single-coil echo mismatch');
    }
    return res.value;
  }

  async writeSingleRegister(address, value, options) {
    const res = await this.request(buildWriteSingleRegister(address, value), options);
    if (res.address !== address || res.value !== value) {
      throw new Error('write-single-register echo mismatch');
    }
    return res.value;
  }

  async writeMultipleCoils(address, values, options) {
    const res = await this.request(buildWriteMultipleCoils(address, values), options);
    if (res.address !== address || res.count !== values.length) {
      throw new Error('write-multiple-coils echo mismatch');
    }
    return res.count;
  }

  async writeMultipleRegisters(address, values, options) {
    const res = await this.request(buildWriteMultipleRegisters(address, values), options);
    if (res.address !== address || res.count !== values.length) {
      throw new Error('write-multiple-registers echo mismatch');
    }
    return res.count;
  }

  /** Read a typed value: table is 'holding' or 'input'. */
  async readTyped(table, address, type, options = {}) {
    const fc = table === 'input' ? FC.READ_INPUT_REGISTERS : FC.READ_HOLDING_REGISTERS;
    if (table !== 'holding' && table !== 'input') {
      throw new RangeError(`table must be 'holding' or 'input', got ${table}`);
    }
    const registers = await this.readRegisters(fc, address, registerCount(type), options);
    return decodeTyped(registers, type, options);
  }

  /** Write a typed value into holding registers. */
  async writeTyped(address, type, value, options = {}) {
    const registers = encodeTyped(value, type, options);
    if (registers.length === 1) return this.writeSingleRegister(address, registers[0], options);
    return this.writeMultipleRegisters(address, registers, options);
  }

  async diagnostics(data = 0x1234, options) {
    const res = await this.request(buildDiagnostics(0x0000, data), options);
    if (res.subFunction !== 0 || res.data !== data) {
      throw new Error('diagnostics echo mismatch');
    }
    return res.data;
  }

  /**
   * Poll an async reader on an interval. Returns a handle with stop()
   * and a done promise that resolves when polling ends. Errors go to
   * onError (default: swallowed into the next cycle, like an HMI tag
   * going stale rather than crashing the panel).
   */
  poll(reader, options = {}) {
    const intervalMs = options.intervalMs === undefined ? 1000 : options.intervalMs;
    const onValue = options.onValue || (() => {});
    const onError = options.onError || (() => {});
    let stopped = false;
    let timer = null;
    let finish;
    const done = new Promise((resolve) => { finish = resolve; });
    const cycle = async () => {
      if (stopped) return finish();
      try {
        onValue(await reader(this));
      } catch (err) {
        onError(err);
      }
      if (stopped) return finish();
      timer = setTimeout(cycle, intervalMs);
      if (timer.unref) timer.unref();
    };
    cycle();
    return {
      done,
      stop() {
        stopped = true;
        if (timer) clearTimeout(timer);
        finish();
      },
    };
  }
}

module.exports = { ModbusClient, TimeoutError };
