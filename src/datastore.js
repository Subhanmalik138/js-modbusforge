'use strict';

/**
 * The four Modbus data tables for one unit (slave) device, plus the
 * request executor that turns a request PDU into a response PDU.
 * Keeping execution transport-free means TCP, RTU-hex inspection and
 * tests all share exactly one implementation of the semantics.
 */

const {
  FC,
  EXCEPTION,
  ModbusException,
  packBits,
  parseRequestPdu,
  buildExceptionPdu,
} = require('./codec');

const TABLES = Object.freeze(['coils', 'discreteInputs', 'holdingRegisters', 'inputRegisters']);
const BIT_TABLES = new Set(['coils', 'discreteInputs']);

class DataStore {
  /**
   * sizes: per-table element counts (default the full 65536 address
   * space; smaller tables make illegal-address behaviour testable and
   * model small devices faithfully).
   */
  constructor(sizes = {}) {
    this.coils = new Uint8Array(tableSize(sizes.coils, 'coils'));
    this.discreteInputs = new Uint8Array(tableSize(sizes.discreteInputs, 'discreteInputs'));
    this.holdingRegisters = new Uint16Array(tableSize(sizes.holdingRegisters, 'holdingRegisters'));
    this.inputRegisters = new Uint16Array(tableSize(sizes.inputRegisters, 'inputRegisters'));
  }

  sizeOf(table) {
    this.assertTable(table);
    return this[table].length;
  }

  assertTable(table) {
    if (!TABLES.includes(table)) {
      throw new RangeError(`unknown table ${table} (use ${TABLES.join(', ')})`);
    }
  }

  /** Bounds check in Modbus terms: out-of-table is exception 0x02. */
  assertRange(table, address, count) {
    this.assertTable(table);
    if (
      !Number.isInteger(address) || !Number.isInteger(count) ||
      address < 0 || count < 1 || address + count > this[table].length
    ) {
      throw new ModbusException(EXCEPTION.ILLEGAL_DATA_ADDRESS);
    }
  }

  readBits(table, address, count) {
    if (!BIT_TABLES.has(table)) throw new RangeError(`${table} is not a bit table`);
    this.assertRange(table, address, count);
    const out = new Array(count);
    for (let i = 0; i < count; i++) out[i] = this[table][address + i] === 1;
    return out;
  }

  writeBits(table, address, values) {
    if (!BIT_TABLES.has(table)) throw new RangeError(`${table} is not a bit table`);
    this.assertRange(table, address, values.length);
    values.forEach((v, i) => { this[table][address + i] = v ? 1 : 0; });
  }

  readRegisters(table, address, count) {
    if (BIT_TABLES.has(table)) throw new RangeError(`${table} is not a register table`);
    this.assertRange(table, address, count);
    return Array.from(this[table].subarray(address, address + count));
  }

  writeRegisters(table, address, values) {
    if (BIT_TABLES.has(table)) throw new RangeError(`${table} is not a register table`);
    this.assertRange(table, address, values.length);
    values.forEach((v, i) => {
      if (!Number.isInteger(v) || v < 0 || v > 0xffff) {
        throw new ModbusException(EXCEPTION.ILLEGAL_DATA_VALUE);
      }
      this[table][address + i] = v;
    });
  }

  // Direct seeding helpers (config files, tests). These throw
  // RangeError instead of a Modbus exception: a bad seed is a local
  // programming error, not a wire fault.
  setBit(table, address, value) {
    this.assertTable(table);
    if (!BIT_TABLES.has(table)) throw new RangeError(`${table} is not a bit table`);
    if (address < 0 || address >= this[table].length) {
      throw new RangeError(`${table}[${address}] is outside the table (size ${this[table].length})`);
    }
    this[table][address] = value ? 1 : 0;
  }

  setRegister(table, address, value) {
    this.assertTable(table);
    if (BIT_TABLES.has(table)) throw new RangeError(`${table} is not a register table`);
    if (address < 0 || address >= this[table].length) {
      throw new RangeError(`${table}[${address}] is outside the table (size ${this[table].length})`);
    }
    if (!Number.isInteger(value) || value < 0 || value > 0xffff) {
      throw new RangeError(`register value must be an integer in 0..65535, got ${value}`);
    }
    this[table][address] = value;
  }
}

function tableSize(value, name) {
  if (value === undefined) return 65536;
  if (!Number.isInteger(value) || value < 1 || value > 65536) {
    throw new RangeError(`${name} size must be an integer in 1..65536, got ${value}`);
  }
  return value;
}

const READ_TABLE = Object.freeze({
  [FC.READ_COILS]: 'coils',
  [FC.READ_DISCRETE_INPUTS]: 'discreteInputs',
  [FC.READ_HOLDING_REGISTERS]: 'holdingRegisters',
  [FC.READ_INPUT_REGISTERS]: 'inputRegisters',
});

const WRITE_FUNCTIONS = new Set([
  FC.WRITE_SINGLE_COIL,
  FC.WRITE_SINGLE_REGISTER,
  FC.WRITE_MULTIPLE_COILS,
  FC.WRITE_MULTIPLE_REGISTERS,
]);

function isWriteFunction(functionCode) {
  return WRITE_FUNCTIONS.has(functionCode);
}

/**
 * Execute one request PDU against a store and return the response PDU.
 * Modbus faults become exception PDUs here; this never throws for a
 * well-formed frame, mirroring how a real device always answers.
 * options.readOnly rejects writes with ILLEGAL_FUNCTION.
 */
function executePdu(store, pdu, options = {}) {
  const functionCode = pdu && pdu.length ? pdu[0] : 0;
  try {
    const req = parseRequestPdu(pdu);
    if (options.readOnly && isWriteFunction(req.functionCode)) {
      throw new ModbusException(EXCEPTION.ILLEGAL_FUNCTION, req.functionCode);
    }
    switch (req.functionCode) {
      case FC.READ_COILS:
      case FC.READ_DISCRETE_INPUTS: {
        const bits = store.readBits(READ_TABLE[req.functionCode], req.address, req.count);
        const packed = packBits(bits);
        return Buffer.concat([Buffer.from([req.functionCode, packed.length]), packed]);
      }
      case FC.READ_HOLDING_REGISTERS:
      case FC.READ_INPUT_REGISTERS: {
        const registers = store.readRegisters(READ_TABLE[req.functionCode], req.address, req.count);
        const out = Buffer.alloc(2 + registers.length * 2);
        out[0] = req.functionCode;
        out[1] = registers.length * 2;
        registers.forEach((r, i) => out.writeUInt16BE(r, 2 + i * 2));
        return out;
      }
      case FC.WRITE_SINGLE_COIL:
        store.writeBits('coils', req.address, [req.value]);
        return Buffer.from(pdu); // response echoes the request
      case FC.WRITE_SINGLE_REGISTER:
        store.writeRegisters('holdingRegisters', req.address, [req.value]);
        return Buffer.from(pdu);
      case FC.WRITE_MULTIPLE_COILS: {
        store.writeBits('coils', req.address, req.values);
        const out = Buffer.alloc(5);
        out[0] = req.functionCode;
        out.writeUInt16BE(req.address, 1);
        out.writeUInt16BE(req.count, 3);
        return out;
      }
      case FC.WRITE_MULTIPLE_REGISTERS: {
        store.writeRegisters('holdingRegisters', req.address, req.values);
        const out = Buffer.alloc(5);
        out[0] = req.functionCode;
        out.writeUInt16BE(req.address, 1);
        out.writeUInt16BE(req.count, 3);
        return out;
      }
      case FC.DIAGNOSTICS:
        // Sub-function 0x0000 "return query data" echoes; others are
        // serial-line diagnostics this simulator does not implement.
        if (req.subFunction !== 0x0000) {
          throw new ModbusException(EXCEPTION.ILLEGAL_FUNCTION, req.functionCode);
        }
        return Buffer.from(pdu);
      default:
        throw new ModbusException(EXCEPTION.ILLEGAL_FUNCTION, req.functionCode);
    }
  } catch (err) {
    if (err instanceof ModbusException) {
      return buildExceptionPdu(functionCode, err.code);
    }
    return buildExceptionPdu(functionCode, EXCEPTION.SERVER_FAILURE);
  }
}

module.exports = { DataStore, TABLES, executePdu, isWriteFunction };
