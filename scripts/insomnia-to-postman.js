/**
 * Convierte un export de Insomnia v4 a Postman Collection v2.1.0
 * Uso: node scripts/insomnia-to-postman.js <input> <output>
 *
 * Maneja:
 *  - Workspaces, request_groups (carpetas) y requests
 *  - Bodies JSON / form / texto plano
 *  - Headers y query params
 *  - Auth tipo "bearer"
 *  - Variables al estilo Insomnia "{{ _.VAR }}" -> Postman "{{VAR}}"
 *  - Environments (los exporta como variables de la colección)
 */

const fs = require('fs');
const path = require('path');

const INSOMNIA_VAR_REGEX = /\{\{\s*_\.([A-Z0-9_]+)\s*\}\}/gi;

function toPostmanVars(value) {
  if (typeof value !== 'string') return value;
  return value.replace(INSOMNIA_VAR_REGEX, '{{$1}}');
}

function buildUrl(rawUrl, parameters = []) {
  const url = toPostmanVars(rawUrl || '');
  const [base, queryFromUrl] = url.split('?');
  const queryParams = [];

  if (queryFromUrl) {
    queryFromUrl.split('&').forEach((pair) => {
      const [key, val = ''] = pair.split('=');
      queryParams.push({ key, value: val });
    });
  }

  parameters.forEach((p) => {
    if (p.disabled) return;
    queryParams.push({
      key: p.name,
      value: toPostmanVars(p.value || ''),
      description: p.description || undefined,
    });
  });

  let host = [];
  let pathSegments = [];
  let protocol;

  try {
    const u = new URL(base.replace(/\{\{[^}]+\}\}/g, 'http://placeholder'));
    protocol = u.protocol.replace(':', '');
    host = u.hostname.split('.');
    pathSegments = u.pathname.split('/').filter(Boolean);
  } catch (_) {
    host = [base];
  }

  if (base.startsWith('{{')) {
    const match = base.match(/^(\{\{[^}]+\}\})(.*)$/);
    if (match) {
      host = [match[1]];
      pathSegments = (match[2] || '').split('/').filter(Boolean);
      protocol = undefined;
    }
  }

  return {
    raw: queryParams.length ? `${base}?${queryParams.map((q) => `${q.key}=${q.value}`).join('&')}` : base,
    protocol,
    host,
    path: pathSegments,
    query: queryParams.length ? queryParams : undefined,
  };
}

function buildBody(body) {
  if (!body || Object.keys(body).length === 0) return undefined;
  const mime = body.mimeType || '';

  if (mime.includes('json') || mime === '') {
    return body.text
      ? {
          mode: 'raw',
          raw: toPostmanVars(body.text),
          options: { raw: { language: 'json' } },
        }
      : undefined;
  }

  if (mime === 'application/x-www-form-urlencoded') {
    return {
      mode: 'urlencoded',
      urlencoded: (body.params || []).map((p) => ({
        key: p.name,
        value: toPostmanVars(p.value || ''),
        disabled: p.disabled || false,
      })),
    };
  }

  if (mime === 'multipart/form-data') {
    return {
      mode: 'formdata',
      formdata: (body.params || []).map((p) => ({
        key: p.name,
        value: toPostmanVars(p.value || ''),
        type: p.type || 'text',
      })),
    };
  }

  return body.text ? { mode: 'raw', raw: toPostmanVars(body.text) } : undefined;
}

function buildAuth(authentication) {
  if (!authentication || !authentication.type || authentication.disabled) return undefined;
  if (authentication.type === 'bearer') {
    return {
      type: 'bearer',
      bearer: [{ key: 'token', value: toPostmanVars(authentication.token || ''), type: 'string' }],
    };
  }
  if (authentication.type === 'basic') {
    return {
      type: 'basic',
      basic: [
        { key: 'username', value: toPostmanVars(authentication.username || ''), type: 'string' },
        { key: 'password', value: toPostmanVars(authentication.password || ''), type: 'string' },
      ],
    };
  }
  return undefined;
}

function buildHeaders(headers = []) {
  return headers
    .filter((h) => !h.disabled)
    .map((h) => ({
      key: h.name,
      value: toPostmanVars(h.value || ''),
      type: 'text',
    }));
}

function buildRequestItem(req) {
  return {
    name: req.name || req.url,
    request: {
      method: (req.method || 'GET').toUpperCase(),
      header: buildHeaders(req.headers),
      auth: buildAuth(req.authentication),
      body: buildBody(req.body),
      url: buildUrl(req.url, req.parameters),
      description: req.description || undefined,
    },
    response: [],
  };
}

function convert(insomniaJson) {
  const resources = insomniaJson.resources || [];
  const workspace = resources.find((r) => r._type === 'workspace');
  const folders = resources.filter((r) => r._type === 'request_group');
  const requests = resources.filter((r) => r._type === 'request');
  const environments = resources.filter((r) => r._type === 'environment');

  const subEnvs = environments.filter((e) => e.parentId && e.parentId.startsWith('env_'));
  const variableSource = subEnvs[0] || environments[0] || { data: {} };
  const variables = Object.entries(variableSource.data || {}).map(([key, value]) => ({
    key,
    value: String(value),
    type: 'default',
  }));

  const folderById = new Map();
  folders.forEach((f) => {
    folderById.set(f._id, {
      _meta: { id: f._id, parentId: f.parentId, sortKey: f.metaSortKey },
      name: f.name,
      item: [],
    });
  });

  folders.forEach((f) => {
    const node = folderById.get(f._id);
    if (folderById.has(f.parentId)) {
      folderById.get(f.parentId).item.push(node);
    }
  });

  requests.forEach((req) => {
    const item = buildRequestItem(req);
    item._meta = { sortKey: req.metaSortKey };
    if (folderById.has(req.parentId)) {
      folderById.get(req.parentId).item.push(item);
    }
  });

  const rootItems = [];
  folders.forEach((f) => {
    if (f.parentId === workspace._id) rootItems.push(folderById.get(f._id));
  });
  requests.forEach((req) => {
    if (req.parentId === workspace._id) rootItems.push(buildRequestItem(req));
  });

  const sortRecursive = (nodes) => {
    nodes.sort((a, b) => (a._meta?.sortKey ?? 0) - (b._meta?.sortKey ?? 0));
    nodes.forEach((n) => {
      if (Array.isArray(n.item)) sortRecursive(n.item);
      delete n._meta;
    });
  };
  sortRecursive(rootItems);

  return {
    info: {
      _postman_id: workspace?._id || 'imported',
      name: workspace?.name || 'Imported from Insomnia',
      description: workspace?.description || 'Convertido automáticamente desde un export de Insomnia v4',
      schema: 'https://schema.getpostman.com/json/collection/v2.1.0/collection.json',
    },
    item: rootItems,
    variable: variables,
  };
}

function main() {
  const [, , inputArg, outputArg] = process.argv;
  const input = inputArg || 'insomnia.json';
  const output = outputArg || 'postman_collection.json';

  const inputPath = path.resolve(process.cwd(), input);
  const outputPath = path.resolve(process.cwd(), output);

  const raw = fs.readFileSync(inputPath, 'utf8');
  const insomnia = JSON.parse(raw);

  if (insomnia._type !== 'export' || insomnia.__export_format !== 4) {
    console.warn('Aviso: el archivo no parece ser un export de Insomnia v4 (continúo de todas formas).');
  }

  const collection = convert(insomnia);
  fs.writeFileSync(outputPath, JSON.stringify(collection, null, 2), 'utf8');

  const count = (function countItems(items) {
    let n = 0;
    items.forEach((i) => {
      if (i.request) n += 1;
      if (Array.isArray(i.item)) n += countItems(i.item);
    });
    return n;
  })(collection.item);

  console.log(`Convertidos ${count} requests -> ${outputPath}`);
  if (collection.variable.length) {
    console.log(`Variables: ${collection.variable.map((v) => v.key).join(', ')}`);
  }
}

main();
