# ModbusForge

A zero-dependency Modbus TCP **simulator and client** in Node.js. Run a
whole plant floor of virtual PLCs from one JSON file — multiple unit ids,
seeded coils/registers, named typed tags, read-only metering units — then
point your real client code at it. Fault injection (dropped replies,
forced exceptions, artificial delay) lets you test the retry and timeout
paths that a well-behaved device never exercises.

The wire codec is shared by everything: the simulator, the client, RTU
framing with CRC-16/MODBUS, and a frame-inspector CLI that shows the exact
bytes for any request.

## Quick start

```bash
node cli/modbusforge.js demo                 # simulator + client, one process
node cli/modbusforge.js check --config examples/plant.json
node cli/modbusforge.js serve --config examples/plant.json   # listens on :5502
```

In another terminal:

```bash
node cli/modbusforge.js read --port 5502 --table holding --address 100 --type uint16 --scale 0.01
# holding[100] (uint16) = 23.5
node cli/modbusforge.js read --port 5502 --unit 7 --table holding --address 0 --count 2
node cli/modbusforge.js write-coil --port 5502 --address 1 --value true
node cli/modbusforge.js write-typed --port 5502 --address 110 --type float32 --value 3.25 --order CDAB
node cli/modbusforge.js scan --port 5502 --from 1 --to 16
node cli/modbusforge.js frame read --address 0 --count 10 --unit 1
# PDU : 03 00 00 00 0a
# TCP : 00 01 00 00 00 06 01 03 00 00 00 0a
# RTU : 01 03 00 00 00 0a c5 cd
```

## Library use

```js
const { ModbusClient, createModbusServer, parseConfig } = require('modbusforge');

// Simulate two devices behind one listener (gateway-style).
const config = parseConfig({
  units: [
    { id: 1, holdingRegisters: { 100: 2350 },
      tags: [{ name: 'steamPressure', table: 'holding', address: 100,
               type: 'uint16', scale: 0.01 }] },
    { id: 9, readOnly: true, inputRegisters: { 0: 230 } },
  ],
});
const server = createModbusServer({ units: config.units });
await server.listen(5502);

// Talk to it (or to real hardware — same client).
const client = new ModbusClient({ port: 5502, unitId: 1, timeoutMs: 2000, retries: 2 });
await client.readCoils(0, 8);
await client.readTyped('holding', 100, 'uint16', { scale: 0.01 });   // 23.5
await client.writeTyped(110, 'float32', 87.5, { order: 'CDAB' });
const poller = client.poll(
  (c) => c.readTyped('holding', 100, 'uint16', { scale: 0.01 }),
  { intervalMs: 1000, onValue: (bar) => console.log(bar), onError: console.error },
);
```

## What it implements

- **Function codes** 01/02/03/04 (read coils, discrete inputs, holding and
  input registers), 05/06 (write single coil/register), 08 diagnostics
  (return-query-data), 15/16 (write multiple coils/registers) — with the
  spec's count limits (2000 bits / 125 registers per read, etc.).
- **All four data tables** per unit, independently sized, so
  illegal-address behaviour (exception `0x02`) matches small devices.
- **Exceptions done properly**: illegal function `0x01`, illegal address
  `0x02`, illegal value `0x03`, server failure `0x04`, and gateway target
  failure `0x0B` for unknown unit ids (or silence, to model a dead serial
  device). Broadcast writes (unit 0) apply to every unit and are never
  answered, per spec.
- **Typed registers**: `int16`, `uint16`, `int32`, `uint32`, `float32` in
  all four byte/word orders (`ABCD`, `BADC`, `CDAB`, `DCBA`), with
  scale/offset conversion between raw counts and engineering units.
- **Client robustness**: serialized requests with transaction-id matching,
  timeouts, retries on timeout/dead socket (never on exception responses —
  the device answered), echo verification on writes, and interval polling
  with per-cycle error reporting.
- **Fault injection** on the simulator: `server.injectFault({ dropNext: 2 })`,
  forced exception codes, and fixed response delay — plus request/exception/
  dropped statistics.
- **Config files** declaring units, seeded values, read-only units and named
  tags; validated hard with path-qualified error messages. See
  [`examples/plant.json`](examples/plant.json).
- **RTU framing** (unit id + PDU + CRC-16/MODBUS) in the codec and CLI, for
  inspecting serial captures even though the transport here is TCP.

## Design decisions

- **Transport-free core.** `executePdu(store, pdu)` turns a request PDU into
  a response PDU with no sockets involved. The TCP server, the tests and the
  frame inspector all share one implementation of the semantics, and Modbus
  faults become exception PDUs there instead of thrown errors — mirroring a
  real device, which always answers.
- **One outstanding request.** The client serializes calls through a promise
  queue. Most field devices handle a single transaction at a time; matching
  that behaviour in the client avoids a whole class of "works against the
  simulator, fails on hardware" surprises.
- **Exceptions are answers.** A Modbus exception response is never retried,
  while timeouts and dead sockets are (on a fresh connection). Conflating
  the two is how polling loops hammer a faulted device.
- **Byte order is explicit everywhere.** Typed reads/writes require naming
  the layout instead of assuming big-endian; the tests pin float32 `1.0` in
  all four orders so the permutations can't silently rot.

## Tests

```bash
npm test        # node --test tests/*.test.js  (zero dependencies, Node >= 18)
```

The suite covers the CRC against the textbook example frame, PDU
build/parse round-trips and limit enforcement, MBAP stream decoding across
split/coalesced TCP chunks, typed-value layouts and scaling, and full
client↔simulator integration: multi-unit isolation, unknown-unit behaviour,
broadcast, read-only units, fault injection with retry, polling, config
validation, and the CLI end to end.

## Layout

```
src/codec.js      PDU builders/parsers, MBAP + RTU framing, exceptions
src/crc16.js      CRC-16/MODBUS
src/datastore.js  four data tables + transport-free request executor
src/typed.js      typed values over registers (orders, scale/offset)
src/server.js     multi-unit TCP simulator with fault injection + stats
src/client.js     serialized client: timeouts, retries, typed I/O, polling
src/config.js     simulator config files and named tags
cli/modbusforge.js  serve / check / read / write / scan / frame / demo
examples/plant.json a boiler, a pump skid and a read-only metering unit
tests/            codec, datastore/typed, server-client integration
```

## License

MIT
