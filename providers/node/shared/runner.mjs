// NDJSON only; all API and secret data remain within this private pipe.
import { readFileSync } from 'node:fs';
import { once } from 'node:events';
import { readFrames } from './framing.mjs';

// The host may submit out of order or skip a timed-out ID. Retain each bit
// exactly, and collapse complete leading blocks into a single high-water mark.
export class RequestIds {
  #prefix = 0;
  #blocks = new Map();
  #other = new Set();

  admit(id) {
    const n = /^host-[1-9][0-9]*$/.test(id) ? Number(id.slice(5)) : NaN;
    if (!Number.isSafeInteger(n)) {
      if (this.#other.has(id)) throw new Error('duplicate_request');
      this.#other.add(id);
      return;
    }
    const block = Math.floor((n - 1) / 32);
    const mask = 1 << ((n - 1) % 32);
    const bits = this.#blocks.get(block) ?? 0;
    if (block < this.#prefix || (bits & mask)) throw new Error('duplicate_request');
    this.#blocks.set(block, bits | mask);
    while (this.#blocks.get(this.#prefix) === -1) {
      this.#blocks.delete(this.#prefix++);
    }
  }
}

// Resolve Ajv from each provider's own pinned dependencies.
export function createRunner(providerId, Ajv, ProviderFault) {
  const contract = name => JSON.parse(readFileSync(new URL(`../../../contracts/protocol-v2.${name}.json`, import.meta.url)));
  const schema = contract('schema');
  const constants = contract('constants');
  const ajv = new Ajv({ strict: false });
  ajv.addSchema(schema);
  const validators = new Map();
  function valid(def, value) {
    if (!validators.has(def)) {
      validators.set(def, ajv.compile({ $ref: `${schema.$id}#/$defs/${def}` }));
    }
    return validators.get(def)(value);
  }

  return async function runProvider(provider, input = process.stdin, output = process.stdout) {
    const ids = new RequestIds();
    const pending = new Set();
    let handshake = false;
    let writeChain = Promise.resolve();

    function sendFrame(response) {
      const frame = JSON.stringify(response) + '\n';
      if (Buffer.byteLength(frame) > 1048577) throw new Error('response_too_large');
      writeChain = writeChain.then(async () => {
        if (!output.write(frame)) await once(output, 'drain');
      });
      return writeChain;
    }

    async function processRequest({ id, method, params }, spec) {
      let response;
      try {
        if (!spec) throw new ProviderFault('invalid_params');
        const result = await provider.handle(method, params);
        if (!valid(spec.result, result)) throw new ProviderFault('upstream_schema_changed');
        response = { v: 2, id, ok: true, result, warnings: [] };
      } catch (e) {
        const error = e instanceof ProviderFault
          ? { code: e.code, retryable: e.retryable, ...(e.retryAfterMs === undefined ? {} : { retryAfterMs: e.retryAfterMs }) }
          : { code: 'upstream_schema_changed', retryable: false };
        response = { v: 2, id, ok: false, error };
      }
      await sendFrame(response);
    }

    try {
      for await (const request of readFrames(input)) {
        const { id, method, params } = request;
        ids.admit(id);
        const spec = constants.methods[method];
        const allowed = spec && spec.providers.includes(providerId) && valid(spec.params, params);
        if (!handshake) {
          if (!allowed || method !== 'system.handshake' || params.providerId !== providerId || params.protocolVersion !== 2) {
            throw new Error('handshake');
          }
          handshake = true;
          await processRequest(request, spec);
          continue;
        }
        if (method === 'system.handshake') {
          await processRequest(request, null);
          continue;
        }
        const task = processRequest(request, allowed ? spec : null);
        pending.add(task);
        task.then(() => pending.delete(task), () => pending.delete(task));
        if (pending.size >= 32) await Promise.race(pending);
      }
      await Promise.all(pending);
      await writeChain;
    } catch {
      process.stderr.write(providerId + '_protocol_failure\n');
      process.exitCode = 2;
    }
  };
}
