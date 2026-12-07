const storage = require('./workflow-storage.cjs');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { StringDecoder } = require('string_decoder');
const io = require('./workflow-io.cjs');

const MAX_LINE_BYTES = 256 * 1024;

// Redact before bytes reach disk. Partial UTF-8 and credentials split across
// stream chunks remain buffered up to MAX_LINE_BYTES. Oversized unbroken lines
// are bounded so memory stays finite, and SHA-256 is computed incrementally.
function create(p, options = {}, binding = {}) {
  const maxLineBytes = options.max_line_bytes || MAX_LINE_BYTES;
  const secrets = [
    ...Object.entries({ ...process.env, ...options.environment, ...binding.env })
      .filter(([key]) => /token|secret|password|passwd|api.?key|authorization/i.test(key))
      .map(([, value]) => value),
    ...(options.secrets || [])
  ].flatMap(value => (typeof value === 'string' ? [value, ...value.split(/\r?\n/)] : []));

  const relative = storage.reference(p, `logs/${crypto.randomUUID()}.full.log`);
  const file = storage.resolveReference(p, relative);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const fd = fs.openSync(file, 'wx', 0o600);
  const hasher = crypto.createHash('sha256');
  const channels = {};
  let closed = false;
  let oversizedLines = 0;

  function emit(text) {
    const clean = io.redact(text, secrets);
    const buf = Buffer.from(clean, 'utf8');
    fs.writeSync(fd, buf);
    hasher.update(buf);
  }

  function consume(channel, text, final = false) {
    const state = channels[channel];
    let remaining = text;

    while (remaining.length > 0) {
      if (state.discarding) {
        const nl = remaining.indexOf('\n');
        if (nl < 0) return;
        state.discarding = false;
        remaining = remaining.slice(nl + 1);
        continue;
      }

      const nl = remaining.indexOf('\n');
      if (nl >= 0) {
        const segment = remaining.slice(0, nl + 1);
        remaining = remaining.slice(nl + 1);
        if (Buffer.byteLength(state.pending, 'utf8') + Buffer.byteLength(segment, 'utf8') > maxLineBytes) {
          const combined = state.pending + segment;
          emit(combined.slice(0, maxLineBytes) + '\n[OWK_OVERSIZED_LINE_TRUNCATED]\n');
          oversizedLines += 1;
        } else {
          emit(state.pending + segment);
        }
        state.pending = '';
        continue;
      }

      // No newline in remaining chunk
      state.pending += remaining;
      remaining = '';
      if (Buffer.byteLength(state.pending, 'utf8') > maxLineBytes) {
        emit(state.pending.slice(0, maxLineBytes) + '\n[OWK_OVERSIZED_LINE_TRUNCATED]\n');
        state.pending = '';
        state.discarding = true;
        oversizedLines += 1;
      }
    }

    if (final && state.pending) {
      emit(state.pending);
      state.pending = '';
    }
  }

  return {
    write(channel, chunk) {
      if (!channels[channel]) {
        channels[channel] = { decoder: new StringDecoder('utf8'), pending: '', discarding: false };
      }
      consume(channel, channels[channel].decoder.write(chunk), false);
    },
    finish() {
      if (!closed) {
        for (const [channel, state] of Object.entries(channels)) {
          consume(channel, state.decoder.end(), true);
        }
        fs.fsyncSync(fd);
        fs.closeSync(fd);
        closed = true;
      }
      return {
        full_log_ref: relative,
        full_log_sha256: hasher.digest('hex'),
        log_complete: oversizedLines === 0,
        redacted_oversized_lines: oversizedLines
      };
    }
  };
}

module.exports = { create, MAX_LINE_BYTES };
