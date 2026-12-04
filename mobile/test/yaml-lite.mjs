// A small, strict YAML subset parser for checking GitHub Actions workflow files in tests without a dependency.
//
// Supports: block mappings and sequences (including "- key: value" items), plain / 'single' / "double" quoted
// scalars, flow sequences ([a, 'b']), literal (|) and folded (>) block scalars, comments, integers and booleans.
// Rejects what it doesn't understand (tabs, flow mappings, anchors, bad indentation, duplicate keys) by throwing,
// so a malformed workflow fails the test instead of being silently misread.

export function parseYaml(text) {
  const lines = String(text).replace(/\r\n?/g, '\n').split('\n').map((raw, i) => {
    const indent = raw.length - raw.trimStart().length;
    if (/^\s*\t/.test(raw)) throw err(i, 'tab in indentation');
    return { raw, indent, text: raw.trim(), no: i + 1 };
  });
  let pos = 0;

  const significant = (l) => l.text !== '' && !l.text.startsWith('#') && l.text !== '---';
  const peek = () => {
    while (pos < lines.length && !significant(lines[pos])) pos++;
    return lines[pos];
  };
  const isItem = (l) => l.text === '-' || l.text.startsWith('- ');

  function parseBlock(indent) {
    const l = peek();
    if (!l) return null;
    if (l.indent !== indent) throw err(l.no - 1, `expected indent ${indent}, got ${l.indent}`);
    return isItem(l) ? parseSequence(indent) : parseMapping(indent);
  }

  function parseMapping(indent) {
    const out = {};
    for (let l = peek(); l && l.indent === indent && !isItem(l); l = peek()) {
      const m = /^("(?:[^"\\]|\\.)*"|'(?:[^']|'')*'|[^\s"'#][^:#]*?)\s*:(?:\s+(.*))?$/.exec(l.text);
      if (!m) throw err(l.no - 1, `expected "key: value", got "${l.text}"`);
      const key = unquote(m[1]);
      if (Object.hasOwn(out, key)) throw err(l.no - 1, `duplicate key "${key}"`);
      const rest = stripComment(m[2] ?? '');
      pos++;
      if (rest === '') {
        const next = peek();
        if (next && next.indent > indent) out[key] = parseBlock(next.indent);
        else if (next && next.indent === indent && isItem(next)) out[key] = parseSequence(indent);
        else out[key] = null;
      } else if (/^[|>][-+]?$/.test(rest)) {
        out[key] = blockScalar(indent, rest);
      } else {
        out[key] = scalar(rest, l.no - 1);
      }
    }
    const l = peek();
    if (l && l.indent > indent) throw err(l.no - 1, `unexpected indent ${l.indent}`);
    return out;
  }

  function parseSequence(indent) {
    const out = [];
    for (let l = peek(); l && l.indent === indent && isItem(l); l = peek()) {
      const content = l.text === '-' ? '' : l.text.slice(2).trimStart();
      if (content === '') {
        pos++;
        const next = peek();
        out.push(next && next.indent > indent ? parseBlock(next.indent) : null);
      } else if (/^("(?:[^"\\]|\\.)*"|'(?:[^']|'')*'|[^\s"'#[{][^:#]*?)\s*:(\s|$)/.test(content)) {
        // "- key: value": the item is a mapping whose keys sit at the column of "key".
        const col = l.raw.indexOf(content);
        lines[pos] = { ...l, indent: col, text: content };
        out.push(parseMapping(col));
      } else {
        pos++;
        out.push(scalar(stripComment(content), l.no - 1));
      }
    }
    return out;
  }

  function blockScalar(indent, header) {
    const body = [];
    let blockIndent = -1;
    while (pos < lines.length) {
      const l = lines[pos];
      if (l.text !== '' && l.indent <= indent) break;
      if (l.text !== '' && blockIndent < 0) blockIndent = l.indent;
      if (l.text !== '' && l.indent < blockIndent) throw err(l.no - 1, 'bad block scalar indentation');
      body.push(l.text === '' ? '' : l.raw.slice(blockIndent));
      pos++;
    }
    while (body.length && body.at(-1) === '') body.pop();
    const joined = header.startsWith('>') ? body.join(' ').replace(/ {2,}/g, ' ') : body.join('\n');
    return header.endsWith('-') ? joined : `${joined}\n`;
  }

  const result = parseBlock(peek()?.indent ?? 0);
  const left = peek();
  if (left) throw err(left.no - 1, `unparsed content "${left.text}"`);
  return result;
}

function err(i, msg) {
  return new SyntaxError(`YAML line ${i + 1}: ${msg}`);
}

function stripComment(s) {
  let q = null;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (q) {
      if (c === q) q = null;
    } else if (c === '"' || c === "'") {
      if (i === 0 || /[\s[,]/.test(s[i - 1])) q = c;
    } else if (c === '#' && (i === 0 || /\s/.test(s[i - 1]))) {
      return s.slice(0, i).trimEnd();
    }
  }
  return s.trimEnd();
}

function unquote(s) {
  if (s.startsWith('"')) return JSON.parse(s);
  if (s.startsWith("'")) return s.slice(1, -1).replace(/''/g, "'");
  return s;
}

function scalar(s, i) {
  if (s.startsWith('"') || s.startsWith("'")) {
    const m = /^("(?:[^"\\]|\\.)*"|'(?:[^']|'')*')$/.exec(s);
    if (!m) throw err(i, `bad quoted scalar ${s}`);
    return unquote(s);
  }
  if (s.startsWith('[')) {
    if (!s.endsWith(']')) throw err(i, `unclosed flow sequence ${s}`);
    const inner = s.slice(1, -1).trim();
    if (!inner) return [];
    return splitFlow(inner, i).map((p) => scalar(p, i));
  }
  if (/^[{&*!%@`|>]/.test(s)) throw err(i, `unsupported YAML syntax: ${s}`);
  if (/:\s/.test(s) && !/\$\{\{.*\}\}/.test(s)) throw err(i, `plain scalar contains ": " (quote it): ${s}`);
  if (/^-?\d+$/.test(s)) return Number(s);
  if (s === 'true' || s === 'false') return s === 'true';
  if (s === 'null' || s === '~') return null;
  return s;
}

function splitFlow(s, i) {
  const parts = [];
  let q = null;
  let cur = '';
  for (const c of s) {
    if (q) {
      if (c === q) q = null;
      cur += c;
    } else if (c === '"' || c === "'") {
      q = c;
      cur += c;
    } else if (c === ',') {
      parts.push(cur.trim());
      cur = '';
    } else if (c === '[' || c === '{') {
      throw err(i, 'nested flow collections are not supported');
    } else cur += c;
  }
  if (q) throw err(i, 'unclosed quote in flow sequence');
  parts.push(cur.trim());
  return parts;
}
