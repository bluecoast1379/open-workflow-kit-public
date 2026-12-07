const fs = require('fs');
const path = require('path');
const DANGEROUS_OBJECT_KEYS = new Set(['__proto__', 'prototype', 'constructor']);

function parseData(text, source = '<memory>') {
  const input = String(text || '').replace(/^\uFEFF/, '');
  if (!input.trim()) throw new Error(`${source}: 文件为空`);
  let parsedJson;
  let jsonParsed = false;
  try {
    parsedJson = JSON.parse(input);
    jsonParsed = true;
  } catch {
    /* 不是 JSON 时再尝试受限 YAML。 */
  }
  if (jsonParsed) {
    assertSafeDataKeys(parsedJson, source);
    return parsedJson;
  }
  try {
    const parsed = parseYamlSubset(input, source);
    assertSafeDataKeys(parsed, source);
    return parsed;
  } catch (yamlError) {
    throw new Error(`${source}: 既不是有效 JSON，也不是支持的 YAML 子集: ${yamlError.message}`);
  }
}

function assertSafeDataKeys(value, source = '<data>', seen = new Set(), location = '$') {
  if (!value || typeof value !== 'object') return;
  if (seen.has(value)) throw new Error(`${source}: ${location} 包含循环引用`);
  seen.add(value);
  for (const key of Object.keys(value)) {
    if (DANGEROUS_OBJECT_KEYS.has(key)) throw new Error(`${source}: ${location}.${key} 为禁止的对象键`);
    assertSafeDataKeys(value[key], source, seen, `${location}.${key}`);
  }
  seen.delete(value);
}

function loadData(file) {
  const resolved = path.resolve(file);
  return parseData(fs.readFileSync(resolved, 'utf8'), resolved);
}

function stripYamlComment(value) {
  let single = false;
  let double = false;
  let escaped = false;
  for (let i = 0; i < value.length; i++) {
    const char = value[i];
    if (double && escaped) {
      escaped = false;
      continue;
    }
    if (double && char === '\\') {
      escaped = true;
      continue;
    }
    if (!double && char === "'") single = !single;
    else if (!single && char === '"') double = !double;
    else if (!single && !double && char === '#' && (i === 0 || /\s/.test(value[i - 1]))) {
      return value.slice(0, i).trimEnd();
    }
  }
  return value.trimEnd();
}

function findYamlColon(value) {
  let square = 0;
  let curly = 0;
  let single = false;
  let double = false;
  let escaped = false;
  for (let i = 0; i < value.length; i++) {
    const char = value[i];
    if (double && escaped) {
      escaped = false;
      continue;
    }
    if (double && char === '\\') {
      escaped = true;
      continue;
    }
    if (!double && char === "'") single = !single;
    else if (!single && char === '"') double = !double;
    else if (!single && !double) {
      if (char === '[') square++;
      else if (char === ']') square--;
      else if (char === '{') curly++;
      else if (char === '}') curly--;
      else if (char === ':' && square === 0 && curly === 0) return i;
    }
  }
  return -1;
}

function splitInline(value) {
  const items = [];
  let start = 0;
  let square = 0;
  let curly = 0;
  let single = false;
  let double = false;
  let escaped = false;
  for (let i = 0; i < value.length; i++) {
    const char = value[i];
    if (double && escaped) {
      escaped = false;
      continue;
    }
    if (double && char === '\\') {
      escaped = true;
      continue;
    }
    if (!double && char === "'") single = !single;
    else if (!single && char === '"') double = !double;
    else if (!single && !double) {
      if (char === '[') square++;
      else if (char === ']') square--;
      else if (char === '{') curly++;
      else if (char === '}') curly--;
      else if (char === ',' && square === 0 && curly === 0) {
        items.push(value.slice(start, i).trim());
        start = i + 1;
      }
    }
  }
  items.push(value.slice(start).trim());
  return items.filter((item) => item.length > 0);
}

function parseYamlScalar(raw, source, lineNumber) {
  const value = stripYamlComment(raw).trim();
  if (value === '') return undefined;
  if (/[\u0000]/.test(value)) throw new Error(`${source}:${lineNumber} 包含 NUL`);
  if (/^(?:&|\*|!|<<:)/.test(value)) throw new Error(`${source}:${lineNumber} 不支持 YAML anchor、alias、tag 或 merge key`);
  if (value.startsWith('"')) {
    try { return JSON.parse(value); } catch { throw new Error(`${source}:${lineNumber} 双引号字符串无效`); }
  }
  if (value.startsWith("'")) {
    if (!value.endsWith("'") || value.length < 2) throw new Error(`${source}:${lineNumber} 单引号字符串未闭合`);
    return value.slice(1, -1).replace(/''/g, "'");
  }
  if (value === 'null' || value === 'Null' || value === 'NULL' || value === '~') return null;
  if (/^(?:true|false)$/i.test(value)) return value.toLowerCase() === 'true';
  if (/^[+-]?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(value)) {
    const number = Number(value);
    if (!Number.isFinite(number)) throw new Error(`${source}:${lineNumber} 数字超出范围`);
    return number;
  }
  if (value.startsWith('[') && value.endsWith(']')) {
    const body = value.slice(1, -1).trim();
    return body ? splitInline(body).map((item) => parseYamlScalar(item, source, lineNumber)) : [];
  }
  if (value.startsWith('{') && value.endsWith('}')) {
    const body = value.slice(1, -1).trim();
    const result = {};
    if (!body) return result;
    for (const item of splitInline(body)) {
      const colon = findYamlColon(item);
      if (colon < 1) throw new Error(`${source}:${lineNumber} inline map 字段无效`);
      const key = parseYamlKey(item.slice(0, colon), source, lineNumber);
      if (Object.hasOwn(result, key)) throw new Error(`${source}:${lineNumber} 重复字段 ${key}`);
      result[key] = parseYamlScalar(item.slice(colon + 1), source, lineNumber);
    }
    return result;
  }
  return value;
}

function parseYamlKey(raw, source, lineNumber) {
  const value = raw.trim();
  if (!value) throw new Error(`${source}:${lineNumber} 字段名为空`);
  const key = (value.startsWith('"') || value.startsWith("'"))
    ? parseYamlScalar(value, source, lineNumber)
    : value;
  if (typeof key !== 'string' || !key || /[\u0000\r\n]/.test(key)) throw new Error(`${source}:${lineNumber} 字段名无效`);
  if (key === '<<') throw new Error(`${source}:${lineNumber} 不支持 YAML merge key`);
  if (DANGEROUS_OBJECT_KEYS.has(key)) throw new Error(`${source}:${lineNumber} 禁止的对象键 ${key}`);
  return key;
}

function parseBlockScalar(rawLines, startRawIndex, parentIndent, indicator) {
  const folded = indicator.startsWith('>');
  const chomp = indicator.endsWith('-') ? 'strip' : indicator.endsWith('+') ? 'keep' : 'clip';
  const collected = [];
  let rawIdx = startRawIndex;
  let baseIndent = null;

  while (rawIdx < rawLines.length) {
    const raw = rawLines[rawIdx];
    const trimmed = raw.trim();
    if (!trimmed) {
      collected.push({ blank: true, raw });
      rawIdx++;
      continue;
    }
    const leading = raw.match(/^ */)[0].length;
    if (leading <= parentIndent) break;
    if (baseIndent === null) baseIndent = leading;
    collected.push({ blank: false, text: raw.slice(Math.min(leading, baseIndent)) });
    rawIdx++;
  }

  let trailingBlanks = 0;
  while (collected.length && collected[collected.length - 1].blank) {
    collected.pop();
    trailingBlanks++;
  }

  let body;
  if (!collected.length) {
    body = chomp === 'keep' ? '\n'.repeat(trailingBlanks) : '';
  } else if (folded) {
    const parts = [];
    let currentPara = [];
    const flushPara = () => {
      if (currentPara.length) {
        parts.push(currentPara.join(' '));
        currentPara = [];
      }
    };
    for (const item of collected) {
      if (item.blank) {
        flushPara();
        parts.push('');
      } else if (/^ /.test(item.text)) {
        flushPara();
        parts.push(item.text);
      } else {
        currentPara.push(item.text);
      }
    }
    flushPara();
    body = parts.join('\n');
    if (chomp === 'clip') body += '\n';
    else if (chomp === 'keep') body += '\n' + '\n'.repeat(trailingBlanks);
  } else {
    body = collected.map(item => (item.blank ? '' : item.text)).join('\n');
    if (chomp === 'clip') body += '\n';
    else if (chomp === 'keep') body += '\n' + '\n'.repeat(trailingBlanks);
  }
  return { value: body, nextRawIndex: rawIdx };
}

function parseYamlSubset(text, source = '<yaml>') {
  const rawLines = String(text).split(/\r?\n/);
  const lines = [];
  let index = 0;

  while (index < rawLines.length) {
    const raw = rawLines[index];
    if (/^\s*\t/.test(raw) || (/^ *[^ ]/.test(raw.replace(/^ +/, '')) && raw.slice(0, raw.search(/\S|$/)).includes('\t'))) {
      throw new Error(`${source}:${index + 1} 缩进不得使用 tab`);
    }
    const withoutComment = stripYamlComment(raw);
    if (!withoutComment.trim() || withoutComment.trimStart().startsWith('---') || withoutComment.trimStart() === '...') {
      index++;
      continue;
    }
    const indentText = withoutComment.match(/^ */)[0];
    if (indentText.length % 2 !== 0) throw new Error(`${source}:${index + 1} 缩进必须是 2 的倍数`);
    const content = withoutComment.slice(indentText.length);
    const entry = { indent: indentText.length, content, number: index + 1, rawIndex: index };
    const colon = !content.startsWith('-') ? findYamlColon(content) : -1;
    const tail = colon > 0 ? content.slice(colon + 1).trim() : '';
    if (colon > 0 && /^[|>][+-]?$/.test(tail)) {
      const block = parseBlockScalar(rawLines, index + 1, indentText.length, tail);
      entry.blockValue = block.value;
      lines.push(entry);
      index = block.nextRawIndex;
      continue;
    }
    lines.push(entry);
    index++;
  }
  if (!lines.length) throw new Error(`${source}: YAML 为空`);

  function parseBlock(position, indent) {
    if (position >= lines.length) throw new Error(`${source}: 缺少嵌套内容`);
    if (lines[position].indent !== indent) throw new Error(`${source}:${lines[position].number} 非法缩进`);
    const isSequence = /^(?:-|-[ ])/.test(lines[position].content);
    const result = isSequence ? [] : {};
    let cursor = position;
    while (cursor < lines.length && lines[cursor].indent === indent) {
      const line = lines[cursor];
      if (isSequence) {
        if (!line.content.startsWith('-')) throw new Error(`${source}:${line.number} 同一层级不能混用 map 与 sequence`);
        const rest = line.content.slice(1).trimStart();
        if (!rest) {
          if (cursor + 1 >= lines.length || lines[cursor + 1].indent <= indent) {
            result.push(null);
            cursor++;
          } else {
            const nested = parseBlock(cursor + 1, lines[cursor + 1].indent);
            result.push(nested.value);
            cursor = nested.next;
          }
          continue;
        }
        const colon = findYamlColon(rest);
        if (colon > 0) {
          const item = {};
          const key = parseYamlKey(rest.slice(0, colon), source, line.number);
          const tail = rest.slice(colon + 1).trim();
          if (/^[|>][+-]?$/.test(tail)) throw new Error(`${source}:${line.number} sequence 内暂不支持 block scalar`);
          if (tail) item[key] = parseYamlScalar(tail, source, line.number);
          else if (cursor + 1 < lines.length && lines[cursor + 1].indent > indent + 1) {
            const nested = parseBlock(cursor + 1, lines[cursor + 1].indent);
            item[key] = nested.value;
            cursor = nested.next - 1;
          } else item[key] = null;
          cursor++;
          if (cursor < lines.length && lines[cursor].indent > indent) {
            const nested = parseBlock(cursor, lines[cursor].indent);
            if (!nested.value || Array.isArray(nested.value) || typeof nested.value !== 'object') {
              throw new Error(`${source}:${lines[cursor].number} sequence map 后必须继续 map 字段`);
            }
            for (const [nestedKey, nestedValue] of Object.entries(nested.value)) {
              if (Object.hasOwn(item, nestedKey)) throw new Error(`${source}:${lines[cursor].number} 重复字段 ${nestedKey}`);
              item[nestedKey] = nestedValue;
            }
            cursor = nested.next;
          }
          result.push(item);
          continue;
        }
        result.push(parseYamlScalar(rest, source, line.number));
        cursor++;
      } else {
        if (line.content.startsWith('-')) throw new Error(`${source}:${line.number} 同一层级不能混用 map 与 sequence`);
        const colon = findYamlColon(line.content);
        if (colon < 1) throw new Error(`${source}:${line.number} map 字段缺少冒号`);
        const key = parseYamlKey(line.content.slice(0, colon), source, line.number);
        if (Object.hasOwn(result, key)) throw new Error(`${source}:${line.number} 重复字段 ${key}`);
        if (Object.hasOwn(line, 'blockValue')) {
          result[key] = line.blockValue;
          cursor++;
          continue;
        }
        const tail = line.content.slice(colon + 1).trim();
        if (tail) {
          result[key] = parseYamlScalar(tail, source, line.number);
          cursor++;
        } else if (cursor + 1 < lines.length && lines[cursor + 1].indent > indent) {
          const nested = parseBlock(cursor + 1, lines[cursor + 1].indent);
          result[key] = nested.value;
          cursor = nested.next;
        } else {
          result[key] = null;
          cursor++;
        }
      }
    }
    if (cursor < lines.length && lines[cursor].indent > indent) {
      throw new Error(`${source}:${lines[cursor].number} 无父字段的额外缩进`);
    }
    return { value: result, next: cursor };
  }

  const parsed = parseBlock(0, lines[0].indent);
  if (parsed.next !== lines.length) throw new Error(`${source}:${lines[parsed.next].number} 无法解析剩余内容`);
  return parsed.value;
}

function stringifyYaml(value, indent = 0) {
  const prefix = ' '.repeat(indent);
  if (Array.isArray(value)) {
    if (!value.length) return `${prefix}[]`;
    return value.map((item) => {
      if (item && typeof item === 'object') {
        return Object.keys(item).length
          ? `${prefix}-\n${stringifyYaml(item, indent + 2)}`
          : `${prefix}- ${Array.isArray(item) ? '[]' : '{}'}`;
      }
      return `${prefix}- ${yamlScalar(item)}`;
    }).join('\n');
  }
  if (value && typeof value === 'object') {
    const entries = Object.entries(value);
    if (!entries.length) return `${prefix}{}`;
    return entries.map(([key, item]) => {
      const encodedKey = /^[A-Za-z0-9_.-]+$/.test(key) ? key : JSON.stringify(key);
      if (item && typeof item === 'object') {
        return Object.keys(item).length
          ? `${prefix}${encodedKey}:\n${stringifyYaml(item, indent + 2)}`
          : `${prefix}${encodedKey}: ${Array.isArray(item) ? '[]' : '{}'}`;
      }
      return `${prefix}${encodedKey}: ${yamlScalar(item)}`;
    }).join('\n');
  }
  return `${prefix}${yamlScalar(value)}`;
}

function yamlScalar(value) {
  if (value === null) return 'null';
  if (typeof value === 'boolean' || typeof value === 'number') return String(value);
  return JSON.stringify(String(value));
}

module.exports = { parseData, loadData, stringifyYaml };
