'use strict';

/**
 * Simulator config files: declare units, seed their tables, and name
 * typed "tags" (the way an HMI/SCADA tag database does) so a plant
 * layout lives in one reviewable JSON file instead of test code.
 *
 * {
 *   "port": 5502,
 *   "unknownUnit": "exception",
 *   "units": [
 *     { "id": 1, "name": "boiler",
 *       "coils": { "0": true },
 *       "holdingRegisters": { "100": 2350 },
 *       "tags": [
 *         { "name": "steamPressure", "table": "holding", "address": 100,
 *           "type": "uint16", "scale": 0.01 }
 *       ] }
 *   ]
 * }
 */

const fs = require('node:fs');
const { DataStore } = require('./datastore');
const { TYPES, ORDERS, registerCount, encodeTyped, decodeTyped } = require('./typed');

class ConfigError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ConfigError';
  }
}

const TABLE_ALIASES = Object.freeze({
  coils: 'coils',
  coil: 'coils',
  discrete: 'discreteInputs',
  discreteInputs: 'discreteInputs',
  holding: 'holdingRegisters',
  holdingRegisters: 'holdingRegisters',
  input: 'inputRegisters',
  inputRegisters: 'inputRegisters',
});

function fail(path, message) {
  throw new ConfigError(`${path}: ${message}`);
}

function parseAddressMap(raw, path, kind) {
  if (raw === undefined) return [];
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    fail(path, 'must be an object mapping address to value');
  }
  return Object.entries(raw).map(([key, value]) => {
    const address = Number(key);
    if (!Number.isInteger(address) || address < 0 || address > 65535) {
      fail(path, `address "${key}" is not an integer in 0..65535`);
    }
    if (kind === 'bit' && typeof value !== 'boolean') {
      fail(path, `value at ${key} must be true or false`);
    }
    if (kind === 'register' && (!Number.isInteger(value) || value < 0 || value > 65535)) {
      fail(path, `value at ${key} must be an integer in 0..65535`);
    }
    return [address, value];
  });
}

function parseTag(raw, path, unitId, store) {
  if (raw === null || typeof raw !== 'object') fail(path, 'tag must be an object');
  const { name, table, address, type } = raw;
  if (typeof name !== 'string' || name.length === 0) fail(path, 'tag needs a non-empty "name"');
  const storeTable = TABLE_ALIASES[table];
  if (!storeTable || storeTable === 'coils' || storeTable === 'discreteInputs') {
    fail(path, `tag "${name}" table must be "holding" or "input"`);
  }
  if (!Number.isInteger(address) || address < 0 || address > 65535) {
    fail(path, `tag "${name}" address must be an integer in 0..65535`);
  }
  if (!TYPES[type]) fail(path, `tag "${name}" type must be one of ${Object.keys(TYPES).join(', ')}`);
  const order = raw.order === undefined ? 'ABCD' : raw.order;
  if (!ORDERS.includes(order)) fail(path, `tag "${name}" order must be one of ${ORDERS.join(', ')}`);
  const scale = raw.scale === undefined ? 1 : raw.scale;
  const offset = raw.offset === undefined ? 0 : raw.offset;
  if (typeof scale !== 'number' || scale === 0) fail(path, `tag "${name}" scale must be a non-zero number`);
  if (typeof offset !== 'number') fail(path, `tag "${name}" offset must be a number`);
  if (address + registerCount(type) > store.sizeOf(storeTable)) {
    fail(path, `tag "${name}" overruns the ${storeTable} table`);
  }
  const tag = { name, unitId, table: storeTable, address, type, order, scale, offset };
  if (raw.value !== undefined) {
    // Seed the tag's registers from its engineering value.
    try {
      const registers = encodeTyped(raw.value, type, { order, scale, offset });
      store.writeRegisters(storeTable, address, registers);
    } catch (err) {
      fail(path, `tag "${name}" value: ${err.message}`);
    }
  }
  return tag;
}

/**
 * Parse + validate a config object (or JSON text) into
 * { host, port, unknownUnit, delayMs, units: Map, tags: [...] }.
 * Tags gain read(store)/write(store, value) helpers via readTag/writeTag.
 */
function parseConfig(input) {
  let raw = input;
  if (typeof input === 'string') {
    try {
      raw = JSON.parse(input);
    } catch (err) {
      throw new ConfigError(`invalid JSON: ${err.message}`);
    }
  }
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    fail('config', 'must be a JSON object');
  }
  const port = raw.port === undefined ? 5502 : raw.port;
  if (!Number.isInteger(port) || port < 0 || port > 65535) fail('port', 'must be an integer in 0..65535');
  const host = raw.host === undefined ? '127.0.0.1' : raw.host;
  if (typeof host !== 'string') fail('host', 'must be a string');
  const unknownUnit = raw.unknownUnit === undefined ? 'exception' : raw.unknownUnit;
  if (!['exception', 'silent'].includes(unknownUnit)) {
    fail('unknownUnit', 'must be "exception" or "silent"');
  }
  const delayMs = raw.delayMs === undefined ? 0 : raw.delayMs;
  if (!Number.isInteger(delayMs) || delayMs < 0) fail('delayMs', 'must be a non-negative integer');

  if (!Array.isArray(raw.units) || raw.units.length === 0) {
    fail('units', 'must be a non-empty array');
  }
  const units = new Map();
  const tags = [];
  const tagNames = new Set();

  raw.units.forEach((unitRaw, i) => {
    const path = `units[${i}]`;
    if (unitRaw === null || typeof unitRaw !== 'object') fail(path, 'unit must be an object');
    const id = unitRaw.id;
    if (!Number.isInteger(id) || id < 1 || id > 247) fail(path, 'id must be an integer in 1..247');
    if (units.has(id)) fail(path, `duplicate unit id ${id}`);
    const store = new DataStore(unitRaw.sizes || {});
    for (const [table, kind] of [
      ['coils', 'bit'],
      ['discreteInputs', 'bit'],
      ['holdingRegisters', 'register'],
      ['inputRegisters', 'register'],
    ]) {
      for (const [address, value] of parseAddressMap(unitRaw[table], `${path}.${table}`, kind)) {
        try {
          if (kind === 'bit') store.setBit(table, address, value);
          else store.setRegister(table, address, value);
        } catch (err) {
          fail(`${path}.${table}`, err.message);
        }
      }
    }
    units.set(id, { store, readOnly: Boolean(unitRaw.readOnly), name: unitRaw.name || null });
    const unitTags = unitRaw.tags === undefined ? [] : unitRaw.tags;
    if (!Array.isArray(unitTags)) fail(`${path}.tags`, 'must be an array');
    unitTags.forEach((tagRaw, j) => {
      const tag = parseTag(tagRaw, `${path}.tags[${j}]`, id, store);
      if (tagNames.has(tag.name)) fail(`${path}.tags[${j}]`, `duplicate tag name "${tag.name}"`);
      tagNames.add(tag.name);
      tags.push(tag);
    });
  });

  return { host, port, unknownUnit, delayMs, units, tags };
}

function loadConfigFile(filePath) {
  let text;
  try {
    text = fs.readFileSync(filePath, 'utf8');
  } catch (err) {
    throw new ConfigError(`cannot read ${filePath}: ${err.message}`);
  }
  return parseConfig(text);
}

/** Current engineering value of a tag, read from its unit's store. */
function readTag(config, tag) {
  const unit = config.units.get(tag.unitId);
  const registers = unit.store.readRegisters(tag.table, tag.address, registerCount(tag.type));
  return decodeTyped(registers, tag.type, tag);
}

/** Write an engineering value into a tag's registers (holding only). */
function writeTag(config, tag, value) {
  if (tag.table !== 'holdingRegisters') {
    throw new ConfigError(`tag "${tag.name}" is in the input table and cannot be written`);
  }
  const unit = config.units.get(tag.unitId);
  unit.store.writeRegisters(tag.table, tag.address, encodeTyped(value, tag.type, tag));
}

module.exports = { ConfigError, parseConfig, loadConfigFile, readTag, writeTag, TABLE_ALIASES };
