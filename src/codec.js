'use strict';

/**
 * Modbus wire codec: PDU builders/parsers, MBAP (TCP) framing and
 * RTU framing. Everything here is pure bytes-in/bytes-out so the same
 * code serves the simulator, the client and the frame-inspector CLI.
 */

const { appendCrc, verifyCrc } = require('./crc16');

const FC = Object.freeze({
  READ_COILS: 0x01,
  READ_DISCRETE_INPUTS: 0x02,
  READ_HOLDING_REGISTERS: 0x03,
  READ_INPUT_REGISTERS: 0x04,
  WRITE_SINGLE_COIL: 0x05,
  WRITE_SINGLE_REGISTER: 0x06,
  DIAGNOSTICS: 0x08,
  WRITE_MULTIPLE_COILS: 0x0f,
  WRITE_MULTIPLE_REGISTERS: 0x10,
});

const EXCEPTION = Object.freeze({
  ILLEGAL_FUNCTION: 0x01,
  ILLEGAL_DATA_ADDRESS: 0x02,
  ILLEGAL_DATA_VALUE: 0x03,
  SERVER_FAILURE: 0x04,
  GATEWAY_TARGET_FAILED: 0x0b,
});

const EXCEPTION_NAMES = Object.freeze({
  0x01: 'Illegal Function',
  0x02: 'Illegal Data Address',
  0x03: 'Illegal Data Value',
  0x04: 'Server Device Failure',
  0x0b: 'Gateway Target Device Failed to Respond',
});

/** A Modbus exception response, as thrown by the client / server core. */
class ModbusException extends Error {
  constructor(code, functionCode) {
    super(
      `Modbus exception 0x${code.toString(16).padStart(2, '0')}` +
        ` (${EXCEPTION_NAMES[code] || 'unknown'})` +
        (functionCode !== undefined ? ` for function 0x${functionCode.toString(16).padStart(2, '0')}` : ''),
    );
    this.name = 'ModbusException';
    this.code = code;
    this.functionCode = functionCode;
  }
}

// Protocol maxima from the Modbus application protocol specification.
const LIMITS = Object.freeze({
  READ_BITS_MAX: 2000,
  READ_REGISTERS_MAX: 125,
  WRITE_COILS_MAX: 1968,
  WRITE_REGISTERS_MAX: 123,
  PDU_MAX: 253,
});

function checkUint16(name, value) {
  if (!Number.isInteger(value) || value < 0 || value > 0xffff) {
    throw new RangeError(`${name} must be an integer in 0..65535, got ${value}`);
  }
}

function checkCount(name, count, max) {
  if (!Number.isInteger(count) || count < 1 || count > max) {
    throw new ModbusException(EXCEPTION.ILLEGAL_DATA_VALUE);
  }
  return count;
}

/** Pack booleans LSB-first, as Modbus bit fields require. */
function packBits(bits) {
  const out = Buffer.alloc(Math.ceil(bits.length / 8));
  bits.forEach((bit, i) => {
    if (bit) out[i >> 3] |= 1 << (i & 7);
  });
  return out;
}

function unpackBits(buffer, count) {
  const bits = new Array(count);
  for (let i = 0; i < count; i++) {
    bits[i] = ((buffer[i >> 3] >> (i & 7)) & 1) === 1;
  }
  return bits;
}

function buildReadRequest(functionCode, address, count) {
  checkUint16('address', address);
  const isBits = functionCode === FC.READ_COILS || functionCode === FC.READ_DISCRETE_INPUTS;
  checkCount('count', count, isBits ? LIMITS.READ_BITS_MAX : LIMITS.READ_REGISTERS_MAX);
  const pdu = Buffer.alloc(5);
  pdu[0] = functionCode;
  pdu.writeUInt16BE(address, 1);
  pdu.writeUInt16BE(count, 3);
  return pdu;
}

function buildWriteSingleCoil(address, value) {
  checkUint16('address', address);
  const pdu = Buffer.alloc(5);
  pdu[0] = FC.WRITE_SINGLE_COIL;
  pdu.writeUInt16BE(address, 1);
  pdu.writeUInt16BE(value ? 0xff00 : 0x0000, 3);
  return pdu;
}

function buildWriteSingleRegister(address, value) {
  checkUint16('address', address);
  checkUint16('value', value);
  const pdu = Buffer.alloc(5);
  pdu[0] = FC.WRITE_SINGLE_REGISTER;
  pdu.writeUInt16BE(address, 1);
  pdu.writeUInt16BE(value, 3);
  return pdu;
}

function buildWriteMultipleCoils(address, values) {
  checkUint16('address', address);
  checkCount('count', values.length, LIMITS.WRITE_COILS_MAX);
  const packed = packBits(values);
  const pdu = Buffer.alloc(6 + packed.length);
  pdu[0] = FC.WRITE_MULTIPLE_COILS;
  pdu.writeUInt16BE(address, 1);
  pdu.writeUInt16BE(values.length, 3);
  pdu[5] = packed.length;
  packed.copy(pdu, 6);
  return pdu;
}

function buildWriteMultipleRegisters(address, values) {
  checkUint16('address', address);
  checkCount('count', values.length, LIMITS.WRITE_REGISTERS_MAX);
  values.forEach((v, i) => checkUint16(`values[${i}]`, v));
  const pdu = Buffer.alloc(6 + values.length * 2);
  pdu[0] = FC.WRITE_MULTIPLE_REGISTERS;
  pdu.writeUInt16BE(address, 1);
  pdu.writeUInt16BE(values.length, 3);
  pdu[5] = values.length * 2;
  values.forEach((v, i) => pdu.writeUInt16BE(v, 6 + i * 2));
  return pdu;
}

function buildDiagnostics(subFunction, data) {
  checkUint16('subFunction', subFunction);
  checkUint16('data', data);
  const pdu = Buffer.alloc(5);
  pdu[0] = FC.DIAGNOSTICS;
  pdu.writeUInt16BE(subFunction, 1);
  pdu.writeUInt16BE(data, 3);
  return pdu;
}

/**
 * Parse and validate a request PDU. Throws ModbusException with
 * ILLEGAL_DATA_VALUE for structurally invalid requests and
 * ILLEGAL_FUNCTION for function codes this implementation lacks.
 */
function parseRequestPdu(pdu) {
  if (!Buffer.isBuffer(pdu) || pdu.length < 1) {
    throw new ModbusException(EXCEPTION.ILLEGAL_DATA_VALUE);
  }
  const fc = pdu[0];
  const bad = () => new ModbusException(EXCEPTION.ILLEGAL_DATA_VALUE, fc);

  switch (fc) {
    case FC.READ_COILS:
    case FC.READ_DISCRETE_INPUTS:
    case FC.READ_HOLDING_REGISTERS:
    case FC.READ_INPUT_REGISTERS: {
      if (pdu.length !== 5) throw bad();
      const address = pdu.readUInt16BE(1);
      const count = pdu.readUInt16BE(3);
      const isBits = fc === FC.READ_COILS || fc === FC.READ_DISCRETE_INPUTS;
      if (count < 1 || count > (isBits ? LIMITS.READ_BITS_MAX : LIMITS.READ_REGISTERS_MAX)) throw bad();
      return { functionCode: fc, address, count };
    }
    case FC.WRITE_SINGLE_COIL: {
      if (pdu.length !== 5) throw bad();
      const raw = pdu.readUInt16BE(3);
      if (raw !== 0xff00 && raw !== 0x0000) throw bad();
      return { functionCode: fc, address: pdu.readUInt16BE(1), value: raw === 0xff00 };
    }
    case FC.WRITE_SINGLE_REGISTER: {
      if (pdu.length !== 5) throw bad();
      return { functionCode: fc, address: pdu.readUInt16BE(1), value: pdu.readUInt16BE(3) };
    }
    case FC.DIAGNOSTICS: {
      if (pdu.length !== 5) throw bad();
      return { functionCode: fc, subFunction: pdu.readUInt16BE(1), data: pdu.readUInt16BE(3) };
    }
    case FC.WRITE_MULTIPLE_COILS: {
      if (pdu.length < 6) throw bad();
      const count = pdu.readUInt16BE(3);
      const byteCount = pdu[5];
      if (count < 1 || count > LIMITS.WRITE_COILS_MAX) throw bad();
      if (byteCount !== Math.ceil(count / 8) || pdu.length !== 6 + byteCount) throw bad();
      return {
        functionCode: fc,
        address: pdu.readUInt16BE(1),
        count,
        values: unpackBits(pdu.subarray(6), count),
      };
    }
    case FC.WRITE_MULTIPLE_REGISTERS: {
      if (pdu.length < 6) throw bad();
      const count = pdu.readUInt16BE(3);
      const byteCount = pdu[5];
      if (count < 1 || count > LIMITS.WRITE_REGISTERS_MAX) throw bad();
      if (byteCount !== count * 2 || pdu.length !== 6 + byteCount) throw bad();
      const values = [];
      for (let i = 0; i < count; i++) values.push(pdu.readUInt16BE(6 + i * 2));
      return { functionCode: fc, address: pdu.readUInt16BE(1), count, values };
    }
    default:
      throw new ModbusException(EXCEPTION.ILLEGAL_FUNCTION, fc);
  }
}

/** Build an exception response PDU: function | 0x80, then the code. */
function buildExceptionPdu(functionCode, code) {
  return Buffer.from([functionCode | 0x80, code]);
}

/**
 * Parse a response PDU. Exception responses throw ModbusException.
 * When expectedFunctionCode is given, a mismatched normal response is
 * a plain Error (protocol violation by the peer, not a Modbus fault).
 */
function parseResponsePdu(pdu, expectedFunctionCode) {
  if (!Buffer.isBuffer(pdu) || pdu.length < 1) throw new Error('empty response PDU');
  const fc = pdu[0];
  if (fc & 0x80) {
    if (pdu.length !== 2) throw new Error('malformed exception response');
    throw new ModbusException(pdu[1], fc & 0x7f);
  }
  if (expectedFunctionCode !== undefined && fc !== expectedFunctionCode) {
    throw new Error(
      `function code mismatch: expected 0x${expectedFunctionCode.toString(16)}, got 0x${fc.toString(16)}`,
    );
  }
  switch (fc) {
    case FC.READ_COILS:
    case FC.READ_DISCRETE_INPUTS: {
      if (pdu.length < 2 || pdu.length !== 2 + pdu[1]) throw new Error('malformed bit-read response');
      return { functionCode: fc, byteCount: pdu[1], packed: Buffer.from(pdu.subarray(2)) };
    }
    case FC.READ_HOLDING_REGISTERS:
    case FC.READ_INPUT_REGISTERS: {
      if (pdu.length < 2 || pdu[1] % 2 !== 0 || pdu.length !== 2 + pdu[1]) {
        throw new Error('malformed register-read response');
      }
      const registers = [];
      for (let i = 0; i < pdu[1] / 2; i++) registers.push(pdu.readUInt16BE(2 + i * 2));
      return { functionCode: fc, registers };
    }
    case FC.WRITE_SINGLE_COIL: {
      if (pdu.length !== 5) throw new Error('malformed write-coil response');
      const raw = pdu.readUInt16BE(3);
      return { functionCode: fc, address: pdu.readUInt16BE(1), value: raw === 0xff00, rawValue: raw };
    }
    case FC.WRITE_SINGLE_REGISTER:
      if (pdu.length !== 5) throw new Error('malformed write-register response');
      return { functionCode: fc, address: pdu.readUInt16BE(1), value: pdu.readUInt16BE(3) };
    case FC.DIAGNOSTICS:
      if (pdu.length !== 5) throw new Error('malformed diagnostics response');
      return { functionCode: fc, subFunction: pdu.readUInt16BE(1), data: pdu.readUInt16BE(3) };
    case FC.WRITE_MULTIPLE_COILS:
    case FC.WRITE_MULTIPLE_REGISTERS:
      if (pdu.length !== 5) throw new Error('malformed write-multiple response');
      return { functionCode: fc, address: pdu.readUInt16BE(1), count: pdu.readUInt16BE(3) };
    default:
      throw new Error(`unsupported response function code 0x${fc.toString(16)}`);
  }
}

/** Wrap a PDU in an MBAP header for Modbus TCP. */
function encodeTcpFrame(transactionId, unitId, pdu) {
  checkUint16('transactionId', transactionId);
  if (!Number.isInteger(unitId) || unitId < 0 || unitId > 255) {
    throw new RangeError(`unitId must be an integer in 0..255, got ${unitId}`);
  }
  const frame = Buffer.alloc(7 + pdu.length);
  frame.writeUInt16BE(transactionId, 0);
  frame.writeUInt16BE(0, 2); // protocol identifier: 0 = Modbus
  frame.writeUInt16BE(pdu.length + 1, 4); // unit id + PDU
  frame[6] = unitId;
  pdu.copy(frame, 7);
  return frame;
}

/**
 * Incremental MBAP stream decoder. TCP gives a byte stream, not
 * messages: frames may arrive split across chunks or coalesced.
 * push() returns every complete frame now available.
 */
class TcpFrameDecoder {
  constructor() {
    this.buffer = Buffer.alloc(0);
  }

  push(chunk) {
    this.buffer = this.buffer.length ? Buffer.concat([this.buffer, chunk]) : Buffer.from(chunk);
    const frames = [];
    for (;;) {
      if (this.buffer.length < 7) break;
      const protocolId = this.buffer.readUInt16BE(2);
      const length = this.buffer.readUInt16BE(4);
      if (protocolId !== 0) throw new Error(`invalid MBAP protocol identifier ${protocolId}`);
      if (length < 2 || length > LIMITS.PDU_MAX + 1) {
        throw new Error(`invalid MBAP length ${length}`);
      }
      const frameLength = 6 + length;
      if (this.buffer.length < frameLength) break;
      frames.push({
        transactionId: this.buffer.readUInt16BE(0),
        unitId: this.buffer[6],
        pdu: Buffer.from(this.buffer.subarray(7, frameLength)),
      });
      this.buffer = this.buffer.subarray(frameLength);
    }
    return frames;
  }
}

/** Wrap a PDU as an RTU frame: unit id, PDU, CRC (low byte first). */
function encodeRtuFrame(unitId, pdu) {
  if (!Number.isInteger(unitId) || unitId < 0 || unitId > 255) {
    throw new RangeError(`unitId must be an integer in 0..255, got ${unitId}`);
  }
  return appendCrc(Buffer.concat([Buffer.from([unitId]), pdu]));
}

/** Decode one complete RTU frame, verifying its CRC. */
function decodeRtuFrame(frame) {
  if (!Buffer.isBuffer(frame) || frame.length < 4) throw new Error('RTU frame too short');
  if (!verifyCrc(frame)) throw new Error('RTU CRC mismatch');
  return { unitId: frame[0], pdu: Buffer.from(frame.subarray(1, frame.length - 2)) };
}

function toHex(buffer) {
  return [...buffer].map((b) => b.toString(16).padStart(2, '0')).join(' ');
}

function fromHex(text) {
  const clean = String(text).replace(/0x/gi, '').replace(/[\s:_-]/g, '');
  if (!/^[0-9a-fA-F]*$/.test(clean) || clean.length % 2 !== 0) {
    throw new Error(`invalid hex string: ${text}`);
  }
  return Buffer.from(clean, 'hex');
}

module.exports = {
  FC,
  EXCEPTION,
  EXCEPTION_NAMES,
  LIMITS,
  ModbusException,
  packBits,
  unpackBits,
  buildReadRequest,
  buildWriteSingleCoil,
  buildWriteSingleRegister,
  buildWriteMultipleCoils,
  buildWriteMultipleRegisters,
  buildDiagnostics,
  parseRequestPdu,
  buildExceptionPdu,
  parseResponsePdu,
  encodeTcpFrame,
  TcpFrameDecoder,
  encodeRtuFrame,
  decodeRtuFrame,
  toHex,
  fromHex,
};
