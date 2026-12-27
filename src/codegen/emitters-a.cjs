'use strict';
/** Emitters (part A): javascript, typescript, python, go, java, csharp */
const { pascal, camel } = require('./spec.cjs');

const P = (s, a = 0) => ' '.repeat(a) + s;

function paramList(ep) {
  const q = ep.params.filter((p) => p !== 'id');
  const hasId = ep.params.includes('id');
  return { q, hasId };
}

/* ------------------------------------------------------------------ JAVASCRIPT */
function jsResource(res, eps) {
  const cls = pascal(res.name) + 'Api';
  const out = [];
  out.push("'use strict';");
  out.push('');
  out.push(`const { pick } = require('../client.js');`);
  out.push('');
  out.push('/**');
  out.push(` * ${cls} — generated client methods for the "${res.name}" resource (${eps.length} endpoints).`);
  out.push(` * Base path: /api/v1/${res.name}`);
  out.push(' */');
  out.push(`class ${cls} {`);
  out.push('  /** @param {import(\'../client.js\').OmniStackClient} client */');
  out.push('  constructor(client) {');
  out.push('    this.client = client;');
  out.push('  }');
  out.push('');
  for (const ep of eps) {
    const { q, hasId } = paramList(ep);
    const args = [];
    if (hasId) args.push('id');
    if (ep.body) args.push('body');
    if (q.length && !ep.body) args.push('params = {}');
    else if (q.length && ep.body) args.push('params = {}');
    const sig = args.join(', ');
    out.push('  /**');
    out.push(`   * ${ep.opName} — ${ep.summary}`);
    out.push(`   * ${ep.method} ${ep.path}`);
    out.push(`   * @param${hasId ? ' {string} id' : ''}${ep.body ? ' {object} body' : ''}${q.length ? ` {object} [params] query: ${q.join(', ')}` : ''}`);
    out.push(`   * @returns {Promise<object>} ${ep.returns} payload`);
    out.push('   */');
    out.push(`  async ${ep.opName}(${sig}) {`);
    let pathExpr = "'" + ep.path + "'";
    if (hasId) pathExpr = "`" + ep.path.replace('{id}', '${encodeURIComponent(id)}') + "`";
    if (q.length) {
      out.push(`    const query = pick(params, [${q.map((x) => `'${x}'`).join(', ')}]);`);
      out.push(`    return this.client.request('${ep.method}', ${pathExpr}, { query${ep.body ? ', body' : ''} });`);
    } else {
      out.push(`    return this.client.request('${ep.method}', ${pathExpr}${ep.body ? ', { body }' : ''});`);
    }
    out.push('  }');
    out.push('');
  }
  out.push('}');
  out.push('');
  out.push(`module.exports = { ${cls} };`);
  return out.join('\n') + '\n';
}

function jsClient() {
  return `'use strict';
/**
 * OmniStack JavaScript SDK — zero-dependency client for the OmniStack Data Intelligence API.
 * Node >= 18 (global fetch). CommonJS.
 */
const DEFAULT_BASE_URL = process.env.OMNISTACK_BASE_URL || 'http://127.0.0.1:8770';

class OmniStackError extends Error {
  constructor(status, body, path) {
    super('OmniStack API error ' + status + ' on ' + path);
    this.name = 'OmniStackError';
    this.status = status;
    this.body = body;
    this.path = path;
  }
}

function pick(obj, keys) {
  const out = {};
  if (!obj) return out;
  for (const k of keys) if (obj[k] !== undefined && obj[k] !== null) out[k] = obj[k];
  return out;
}

function buildQuery(query) {
  const parts = [];
  for (const [k, v] of Object.entries(query || {})) {
    if (v === undefined || v === null) continue;
    parts.push(encodeURIComponent(k) + '=' + encodeURIComponent(String(v)));
  }
  return parts.length ? '?' + parts.join('&') : '';
}

class OmniStackClient {
  constructor(options = {}) {
    this.baseUrl = String(options.baseUrl || DEFAULT_BASE_URL).replace(/\\/+$/, '');
    this.apiKey = options.apiKey || process.env.OMNISTACK_API_KEY || '';
    this.timeoutMs = Number(options.timeoutMs || 15000);
    this.retries = Number(options.retries === undefined ? 2 : options.retries);
    this.fetch = options.fetch || globalThis.fetch;
    if (typeof this.fetch !== 'function') throw new Error('fetch is required (Node >= 18)');
  }

  url(path, query) {
    return this.baseUrl + path + buildQuery(query);
  }

  async request(method, path, opts = {}) {
    const { query = {}, body, headers = {}, timeoutMs = this.timeoutMs } = opts;
    const url = this.url(path, query);
    const init = { method, headers: { accept: 'application/json', ...headers } };
    if (this.apiKey) init.headers.authorization = 'Bearer ' + this.apiKey;
    if (body !== undefined) {
      init.headers['content-type'] = 'application/json';
      init.body = JSON.stringify(body);
    }
    let lastErr = null;
    for (let attempt = 0; attempt <= this.retries; attempt++) {
      try {
        const res = await this.fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
        const text = await res.text();
        let data = null;
        try { data = text ? JSON.parse(text) : null; } catch { data = text; }
        if (!res.ok) {
          if ((res.status === 429 || res.status >= 500) && attempt < this.retries) {
            await new Promise((r) => setTimeout(r, 250 * Math.pow(2, attempt)));
            continue;
          }
          throw new OmniStackError(res.status, data, path);
        }
        return data;
      } catch (err) {
        lastErr = err;
        if (err && err.name === 'OmniStackError') throw err;
        if (attempt >= this.retries) break;
        await new Promise((r) => setTimeout(r, 250 * Math.pow(2, attempt)));
      }
    }
    throw lastErr || new Error('request failed: ' + method + ' ' + path);
  }
}

module.exports = { OmniStackClient, OmniStackError, pick, buildQuery, DEFAULT_BASE_URL };
`;
}

function jsIndex(resources) {
  const lines = ["'use strict';", "const { OmniStackClient, OmniStackError, pick, buildQuery } = require('./client.js');"];
  for (const r of resources) {
    const cls = pascal(r.name) + 'Api';
    lines.push(`const { ${cls} } = require('./resources/${r.name}.js');`);
  }
  lines.push('');
  lines.push('function createClient(options = {}) {');
  lines.push('  const client = new OmniStackClient(options);');
  lines.push('  const apis = {');
  for (const r of resources) {
    const cls = pascal(r.name) + 'Api';
    lines.push(`    ${camel(r.name)}: new ${cls}(client),`);
  }
  lines.push('  };');
  lines.push('  return { client, ...apis };');
  lines.push('}');
  lines.push('');
  lines.push('module.exports = { createClient, OmniStackClient, OmniStackError, pick, buildQuery };');
  return lines.join('\n') + '\n';
}

/* ------------------------------------------------------------------ TYPESCRIPT */
function tsResource(res, eps) {
  const cls = pascal(res.name) + 'Api';
  const out = [];
  out.push('/* Auto-generated OmniStack TypeScript SDK resource: ' + res.name + ' */');
  out.push("import type { OmniStackClient, QueryParams } from '../client';");
  out.push('');
  out.push(`export interface ${pascal(res.singular)}Item {`);
  for (const f of res.fields) out.push(`  ${f.name}${f.type === 'string[]' ? '?' : '?'}: ${f.type === 'string[]' ? 'string[]' : f.type === 'string' ? 'string' : 'unknown'};`);
  out.push('  [key: string]: unknown;');
  out.push('}');
  out.push('');
  out.push(`export interface ${pascal(res.name)}Page { items: ${pascal(res.singular)}Item[]; total: number; limit: number; offset: number; }`);
  out.push('');
  for (const ep of eps) {
    const { q, hasId } = paramList(ep);
    const base = ep.opName;
    out.push(`export interface ${pascal(base)}Params {`);
    for (const p of q) out.push(`  ${p}?: ${p === 'limit' || p === 'offset' ? 'number' : 'string'};`);
    if (!q.length) out.push('  [key: string]: never;');
    out.push('}');
    const argParts = [];
    if (hasId) argParts.push('id: string');
    if (ep.body) argParts.push(`body: Record<string, unknown>`);
    if (q.length) argParts.push(`params: ${pascal(base)}Params = {}`);
    out.push(`export interface ${pascal(base)}Result { ok: boolean; data: Record<string, unknown>; }`);
  }
  out.push('');
  out.push(`export class ${cls} {`);
  out.push('  constructor(private readonly client: OmniStackClient) {}');
  out.push('');
  for (const ep of eps) {
    const { q, hasId } = paramList(ep);
    const argParts = [];
    if (hasId) argParts.push('id: string');
    if (ep.body) argParts.push('body: Record<string, unknown>');
    if (q.length) argParts.push(`params: ${pascal(ep.opName)}Params = {}`);
    out.push(`  /** ${ep.summary} — ${ep.method} ${ep.path} */`);
    out.push(`  async ${ep.opName}(${argParts.join(', ')}): Promise<Record<string, unknown>> {`);
    let pathExpr = "'" + ep.path + "'";
    if (hasId) pathExpr = '`' + ep.path.replace('{id}', '${encodeURIComponent(id)}') + '`';
    const qObj = q.length ? `{ ${q.map((x) => `${x}: (params as QueryParams).${x}`).join(', ')} } as QueryParams` : 'undefined';
    out.push(`    return this.client.request('${ep.method}', ${pathExpr}, ${ep.body ? 'body' : 'undefined'}, ${qObj});`);
    out.push('  }');
    out.push('');
  }
  out.push('}');
  return out.join('\n') + '\n';
}

function tsClient() {
  return `/* OmniStack TypeScript SDK client (zero dependencies, fetch-based). */
export type QueryParams = Record<string, string | number | boolean | undefined>;

export class OmniStackError extends Error {
  constructor(public readonly status: number, public readonly body: unknown, public readonly path: string) {
    super('OmniStack API error ' + status + ' on ' + path);
    this.name = 'OmniStackError';
  }
}

export interface ClientOptions {
  baseUrl?: string;
  apiKey?: string;
  timeoutMs?: number;
  retries?: number;
  fetch?: typeof fetch;
}

export class OmniStackClient {
  readonly baseUrl: string;
  private readonly apiKey: string;
  private readonly timeoutMs: number;
  private readonly retries: number;
  private readonly fetchImpl: typeof fetch;

  constructor(options: ClientOptions = {}) {
    this.baseUrl = String(options.baseUrl || process.env.OMNISTACK_BASE_URL || 'http://127.0.0.1:8770').replace(/\\/+$/, '');
    this.apiKey = options.apiKey || process.env.OMNISTACK_API_KEY || '';
    this.timeoutMs = Number(options.timeoutMs || 15000);
    this.retries = Number(options.retries === undefined ? 2 : options.retries);
    this.fetchImpl = options.fetch || globalThis.fetch;
  }

  url(path: string, query?: QueryParams): string {
    const parts: string[] = [];
    for (const [k, v] of Object.entries(query || {})) {
      if (v === undefined || v === null) continue;
      parts.push(encodeURIComponent(k) + '=' + encodeURIComponent(String(v)));
    }
    return this.baseUrl + path + (parts.length ? '?' + parts.join('&') : '');
  }

  async request(method: string, path: string, body?: unknown, query?: QueryParams): Promise<Record<string, unknown>> {
    const init: RequestInit = { method, headers: { accept: 'application/json' } };
    const headers = init.headers as Record<string, string>;
    if (this.apiKey) headers.authorization = 'Bearer ' + this.apiKey;
    if (body !== undefined) { headers['content-type'] = 'application/json'; init.body = JSON.stringify(body); }
    let lastErr: unknown = null;
    for (let attempt = 0; attempt <= this.retries; attempt++) {
      try {
        const res = await this.fetchImpl(this.url(path, query), { ...init, signal: AbortSignal.timeout(this.timeoutMs) });
        const text = await res.text();
        let data: unknown = null;
        try { data = text ? JSON.parse(text) : null; } catch { data = text; }
        if (!res.ok) {
          if ((res.status === 429 || res.status >= 500) && attempt < this.retries) { await new Promise((r) => setTimeout(r, 250 * Math.pow(2, attempt))); continue; }
          throw new OmniStackError(res.status, data, path);
        }
        return data as Record<string, unknown>;
      } catch (err) {
        lastErr = err;
        if (err instanceof OmniStackError) throw err;
        if (attempt >= this.retries) break;
        await new Promise((r) => setTimeout(r, 250 * Math.pow(2, attempt)));
      }
    }
    throw lastErr instanceof Error ? lastErr : new Error('request failed');
  }
}
`;
}

/* ------------------------------------------------------------------ PYTHON */
function pyResource(res, eps) {
  const cls = pascal(res.name) + 'Api';
  const out = [];
  out.push('"""OmniStack Python SDK — resource: ' + res.name + ' (generated)."""');
  out.push('from __future__ import annotations');
  out.push('');
  out.push('from typing import Any, Dict, List, Optional');
  out.push('from urllib.parse import quote');
  out.push('');
  out.push('');
  out.push(`class ${cls}:`);
  out.push(`    """Client methods for /api/v1/${res.name} (${eps.length} endpoints)."""`);
  out.push('');
  out.push('    def __init__(self, client: "OmniStackClient") -> None:');
  out.push('        self.client = client');
  out.push('');
  for (const ep of eps) {
    const { q, hasId } = paramList(ep);
    const args = ['self'];
    if (hasId) args.push('id: str');
    if (ep.body) args.push('body: Dict[str, Any]');
    if (q.length) args.push('**params: Any');
    out.push(`    def ${snake(ep.opName)}(${args.join(', ')}) -> Any:`);
    out.push(`        """${ep.summary}`);
    out.push('');
    out.push(`        ${ep.method} ${ep.path}`);
    if (hasId) out.push('');
    out.push('        Args:');
    if (hasId) out.push('            id: resource id (path parameter)');
    if (ep.body) out.push('            body: JSON request body');
    if (q.length) out.push('            **params: query parameters: ' + q.join(', '));
    out.push('');
    out.push(`        Returns: ${ep.returns} payload (dict).`);
    out.push('        """');
    if (hasId) out.push(`        path = "${ep.path}".replace("{id}", quote(str(id), safe=""))`);
    else out.push(`        path = "${ep.path}"`);
    if (q.length) out.push(`        query = {k: v for k, v in params.items() if v is not None and k in (${q.map((x) => `"${x}"`).join(', ')})}`);
    else out.push('        query = {}');
    const kwargs = [];
    if (q.length) kwargs.push('query=query');
    if (ep.body) kwargs.push('body=body');
    out.push(`        return self.client.request("${ep.method}", path, ${kwargs.join(', ')})`);
    out.push('');
  }
  return out.join('\n') + '\n';
}

function snake(s) { return String(s).replace(/([a-z0-9])([A-Z])/g, '$1_$2').replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2').toLowerCase(); }

function pyClient() {
  return `"""OmniStack Python SDK client — zero third-party dependencies (stdlib only)."""
from __future__ import annotations

import json
import os
import time
import urllib.error
import urllib.parse
import urllib.request
from typing import Any, Dict, Optional

DEFAULT_BASE_URL = os.environ.get("OMNISTACK_BASE_URL", "http://127.0.0.1:8770")


class OmniStackError(RuntimeError):
    """Raised when the OmniStack API returns a non-2xx response."""

    def __init__(self, status: int, body: Any, path: str) -> None:
        super().__init__(f"OmniStack API error {status} on {path}")
        self.status = status
        self.body = body
        self.path = path


class OmniStackClient:
    """Minimal HTTP client for the OmniStack Data Intelligence API (urllib based)."""

    def __init__(self, base_url: Optional[str] = None, api_key: Optional[str] = None, timeout: float = 15.0, retries: int = 2) -> None:
        self.base_url = (base_url or DEFAULT_BASE_URL).rstrip("/")
        self.api_key = api_key or os.environ.get("OMNISTACK_API_KEY", "")
        self.timeout = timeout
        self.retries = retries

    def build_url(self, path: str, query: Optional[Dict[str, Any]] = None) -> str:
        url = self.base_url + path
        if query:
            items = {k: v for k, v in query.items() if v is not None}
            if items:
                url += "?" + urllib.parse.urlencode(items)
        return url

    def request(self, method: str, path: str, query: Optional[Dict[str, Any]] = None, body: Any = None, headers: Optional[Dict[str, str]] = None) -> Any:
        url = self.build_url(path, query)
        data = None
        hdrs = {"Accept": "application/json"}
        if headers:
            hdrs.update(headers)
        if self.api_key:
            hdrs["Authorization"] = "Bearer " + self.api_key
        if body is not None:
            data = json.dumps(body).encode("utf-8")
            hdrs["Content-Type"] = "application/json"
        last_err: Optional[Exception] = None
        for attempt in range(self.retries + 1):
            req = urllib.request.Request(url, data=data, method=method, headers=hdrs)
            try:
                with urllib.request.urlopen(req, timeout=self.timeout) as resp:
                    raw = resp.read().decode("utf-8", errors="replace")
                    return json.loads(raw) if raw else None
            except urllib.error.HTTPError as exc:
                raw = exc.read().decode("utf-8", errors="replace")
                try:
                    parsed = json.loads(raw) if raw else None
                except ValueError:
                    parsed = raw
                if exc.code in (429, 500, 502, 503, 504) and attempt < self.retries:
                    time.sleep(0.25 * (2 ** attempt))
                    last_err = OmniStackError(exc.code, parsed, path)
                    continue
                raise OmniStackError(exc.code, parsed, path) from None
            except Exception as exc:  # noqa: BLE001 - network errors are retried
                last_err = exc
                if attempt < self.retries:
                    time.sleep(0.25 * (2 ** attempt))
                    continue
                raise
        if last_err:
            raise last_err
        return None
`;
}

function pyIndex(resources) {
  const out = [];
  out.push('"""OmniStack Python SDK — package root (generated)."""');
  out.push('from __future__ import annotations');
  out.push('');
  out.push('from typing import Any, Dict, Optional');
  out.push('');
  out.push('from .client import OmniStackClient, OmniStackError, DEFAULT_BASE_URL');
  out.push('from urllib.parse import quote');
  out.push('');
  for (const r of resources) out.push(`from .resources.${r.name} import ${pascal(r.name)}Api`);
  out.push('');
  out.push('');
  out.push('class OmniStack:');
  out.push('    """Aggregate facade: one attribute per resource API."""');
  out.push('');
  out.push('    def __init__(self, base_url: Optional[str] = None, api_key: Optional[str] = None, timeout: float = 15.0, retries: int = 2) -> None:');
  out.push('        self.client = OmniStackClient(base_url=base_url, api_key=api_key, timeout=timeout, retries=retries)');
  for (const r of resources) out.push(`        self.${r.name} = ${pascal(r.name)}Api(self.client)`);
  out.push('');
  out.push('');
  out.push('__all__ = ["OmniStack", "OmniStackClient", "OmniStackError", "DEFAULT_BASE_URL", "quote"]');
  return out.join('\n') + '\n';
}

/* ------------------------------------------------------------------ GO */
function goResource(res, eps) {
  const out = [];
  out.push(`// Code generated by OmniStack SDK codegen. DO NOT EDIT.`);
  out.push(`// Resource: ${res.name}`);
  out.push('package omnistack');
  out.push('');
  out.push('import (');
  out.push('\t"context"');
  out.push('\t"net/url"');
  out.push(')');
  out.push('');
  out.push(`// ${pascal(res.name)}Service groups the "${res.name}" endpoints.`);
  out.push(`type ${pascal(res.name)}Service struct { c *Client }`);
  out.push('');
  out.push(`// ${pascal(res.name)} returns the "${res.name}" service.`);
  out.push(`func (c *Client) ${pascal(res.name)}() *${pascal(res.name)}Service { return &${pascal(res.name)}Service{c: c} }`);
  out.push('');
  for (const ep of eps) {
    const { q, hasId } = paramList(ep);
    const paramsName = pascal(ep.opName) + 'Params';
    out.push(`// ${paramsName} holds query/body parameters for ${ep.opName}.`);
    out.push(`type ${paramsName} struct {`);
    for (const p of q) out.push(`\t${pascal(p)} ${p === 'limit' || p === 'offset' ? 'int' : 'string'}`);
    if (q.length) out.push(`\tBody map[string]any`);
    else if (ep.body) out.push(`\tBody map[string]any`);
    out.push('}');
    out.push('');
    out.push(`// ${ep.opName} — ${ep.summary} (${ep.method} ${ep.path}).`);
    if (hasId) {
      out.push(`func (s *${pascal(res.name)}Service) ${ep.opName}(ctx context.Context, id string, p ${paramsName}) (map[string]any, error) {`);
      out.push(`\tpath := "${ep.path}".replace("{id}", url.PathEscape(id))`);
    } else {
      out.push(`func (s *${pascal(res.name)}Service) ${ep.opName}(ctx context.Context, p ${paramsName}) (map[string]any, error) {`);
      out.push(`\tpath := "${ep.path}"`);
    }
    if (q.length) {
      out.push('\tq := url.Values{}');
      for (const p of q) out.push(`\tif p.${pascal(p)} != "" && p.${pascal(p)} != 0 { q.Set("${p}", fmtAny(p.${pascal(p)})) }`);
    } else out.push('\tq := url.Values{}');
    if (ep.body) out.push(`\treturn s.c.do(ctx, "${ep.method}", path, q, p.Body)`);
    else out.push(`\treturn s.c.do(ctx, "${ep.method}", path, q, nil)`);
    out.push('}');
    out.push('');
  }
  return out.join('\n') + '\n';
}

function goClient() {
  return `// Code generated by OmniStack SDK codegen. DO NOT EDIT.
// Package omnistack is a zero-dependency Go client for the OmniStack Data Intelligence API.
package omnistack

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"strconv"
	"strings"
	"time"
)

// Client is the OmniStack API client.
type Client struct {
	BaseURL    string
	APIKey     string
	HTTPClient *http.Client
	Retries    int
}

// APIError is returned for non-2xx responses.
type APIError struct {
	Status int
	Body   string
	Path   string
}

func (e *APIError) Error() string { return fmt.Sprintf("omnistack api error %d on %s", e.Status, e.Path) }

// NewClient builds a Client with sensible defaults (env OMNISTACK_BASE_URL / OMNISTACK_API_KEY).
func NewClient(baseURL, apiKey string) *Client {
	if baseURL == "" {
		baseURL = os.Getenv("OMNISTACK_BASE_URL")
	}
	if baseURL == "" {
		baseURL = "http://127.0.0.1:8770"
	}
	if apiKey == "" {
		apiKey = os.Getenv("OMNISTACK_API_KEY")
	}
	return &Client{BaseURL: strings.TrimRight(baseURL, "/"), APIKey: apiKey, HTTPClient: &http.Client{Timeout: 15 * time.Second}, Retries: 2}
}

func fmtAny(v any) string {
	switch t := v.(type) {
	case string:
		return t
	case int:
		return strconv.Itoa(t)
	case int64:
		return strconv.FormatInt(t, 10)
	case bool:
		return strconv.FormatBool(t)
	default:
		return fmt.Sprint(v)
	}
}

func (c *Client) do(ctx context.Context, method, path string, q url.Values, body map[string]any) (map[string]any, error) {
	u := c.BaseURL + path
	if len(q) > 0 {
		u += "?" + q.Encode()
	}
	var payload []byte
	if body != nil {
		var err error
		payload, err = json.Marshal(body)
		if err != nil {
			return nil, err
		}
	}
	var lastErr error
	for attempt := 0; attempt <= c.Retries; attempt++ {
		req, err := http.NewRequestWithContext(ctx, method, u, bytes.NewReader(payload))
		if err != nil {
			return nil, err
		}
		req.Header.Set("Accept", "application/json")
		if body != nil {
			req.Header.Set("Content-Type", "application/json")
		}
		if c.APIKey != "" {
			req.Header.Set("Authorization", "Bearer "+c.APIKey)
		}
		resp, err := c.HTTPClient.Do(req)
		if err != nil {
			lastErr = err
			time.Sleep(time.Duration(250*(1<<attempt)) * time.Millisecond)
			continue
		}
		raw, _ := io.ReadAll(resp.Body)
		resp.Body.Close()
		if resp.StatusCode >= 200 && resp.StatusCode < 300 {
			out := map[string]any{}
			if len(raw) > 0 {
				_ = json.Unmarshal(raw, &out)
			}
			return out, nil
		}
		apiErr := &APIError{Status: resp.StatusCode, Body: string(raw), Path: path}
		if (resp.StatusCode == 429 || resp.StatusCode >= 500) && attempt < c.Retries {
			lastErr = apiErr
			time.Sleep(time.Duration(250*(1<<attempt)) * time.Millisecond)
			continue
		}
		return nil, apiErr
	}
	return nil, lastErr
}
`;
}

/* ------------------------------------------------------------------ JAVA */
function javaResource(res, eps) {
  const cls = pascal(res.name) + 'Api';
  const out = [];
  out.push(`package omnistack.sdk.resources;`);
  out.push('');
  out.push(`import omnistack.sdk.OmniStackClient;`);
  out.push('import java.util.Map;');
  out.push('');
  out.push(`/** Generated API for resource "${res.name}" (${eps.length} endpoints). */`);
  out.push(`public class ${cls} {`);
  out.push('    private final OmniStackClient client;');
  out.push('');
  out.push(`    public ${cls}(OmniStackClient client) {`);
  out.push('        this.client = client;');
  out.push('    }');
  out.push('');
  for (const ep of eps) {
    const { q, hasId } = paramList(ep);
    const cap = pascal(ep.opName);
    // params record
    const recFields = [];
    if (hasId) recFields.push('String id');
    for (const p of q) recFields.push((p === 'limit' || p === 'offset' ? 'Integer ' : 'String ') + camel(p));
    if (ep.body) recFields.push('Map<String, Object> body');
    out.push(`    /** ${ep.summary} — ${ep.method} ${ep.path} */`);
    if (recFields.length) out.push(`    public record ${cap}Params(${recFields.join(', ')}) {}`);
    out.push(`    public Map<String, Object> ${camel(ep.opName)}(${recFields.length ? cap + 'Params params' : ''}) {`);
    if (hasId && !q.length && !ep.body) out.push(`        return client.request("${ep.method}", "${ep.path}".replace("{id}", encode(params.id())), Map.of());`);
    else if (hasId && q.length) out.push(`        return client.request("${ep.method}", "${ep.path}".replace("{id}", encode(params.id())), query(params));`);
    else if (!hasId && q.length) out.push(`        return client.request("${ep.method}", "${ep.path}", query(params));`);
    else out.push(`        return client.request("${ep.method}", "${ep.path}", Map.of());`);
    out.push('    }');
    out.push('');
  }
  // query helper
  out.push('    private Map<String, String> query(' + (eps.some((e) => paramList(e).q.length) ? 'Object params' : 'Object ignored') + ') {');
  out.push('        Map<String, String> out = new java.util.LinkedHashMap<>();');
  out.push('        if (params == null) return out;');
  out.push('        for (String name : params.getClass().getRecordComponents().length == 0 ? new String[0] : componentNames(params)) {');
  out.push('            try {');
  out.push('                Object v = params.getClass().getMethod(name + "()").invoke(params);');
  out.push('                if (v != null && !"id".equals(name) && !"body".equals(name)) out.put(name, String.valueOf(v));');
  out.push('            } catch (ReflectiveOperationException ignored) { }');
  out.push('        }');
  out.push('        return out;');
  out.push('    }');
  out.push('');
  out.push('    private static String[] componentNames(Object params) {');
  out.push('        var comps = params.getClass().getRecordComponents();');
  out.push('        String[] names = new String[comps.length];');
  out.push('        for (int i = 0; i < comps.length; i++) names[i] = comps[i].getName();');
  out.push('        return names;');
  out.push('    }');
  out.push('');
  out.push('    private static String encode(String v) {');
  out.push('        return java.net.URLEncoder.encode(v == null ? "" : v, java.nio.charset.StandardCharsets.UTF_8);');
  out.push('    }');
  out.push('}');
  return out.join('\n') + '\n';
}

function javaClient() {
  return `package omnistack.sdk;

import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.Map;
import java.util.StringJoiner;

/** OmniStack Java SDK client — java.net.http, zero dependencies. */
public class OmniStackClient {
    private final String baseUrl;
    private final String apiKey;
    private final HttpClient http;
    private final int retries;

    public OmniStackClient(String baseUrl, String apiKey) {
        this.baseUrl = (baseUrl == null || baseUrl.isEmpty() ? System.getenv().getOrDefault("OMNISTACK_BASE_URL", "http://127.0.0.1:8770") : baseUrl).replaceAll("/+$", "");
        this.apiKey = apiKey == null ? System.getenv().getOrDefault("OMNISTACK_API_KEY", "") : apiKey;
        this.http = HttpClient.newBuilder().connectTimeout(Duration.ofSeconds(10)).build();
        this.retries = 2;
    }

    public OmniStackClient() { this(null, null); }

    public String baseUrl() { return baseUrl; }

    public Map<String, Object> request(String method, String path, Map<String, String> query) {
        return request(method, path, query, null);
    }

    @SuppressWarnings("unchecked")
    public Map<String, Object> request(String method, String path, Map<String, String> query, String jsonBody) {
        String url = buildUrl(path, query);
        int attempt = 0;
        RuntimeException last = null;
        while (attempt <= retries) {
            try {
                HttpRequest.Builder b = HttpRequest.newBuilder(URI.create(url)).timeout(Duration.ofSeconds(20)).header("Accept", "application/json");
                if (!apiKey.isEmpty()) b.header("Authorization", "Bearer " + apiKey);
                if (jsonBody != null) {
                    b.header("Content-Type", "application/json");
                    b.method(method, HttpRequest.BodyPublishers.ofString(jsonBody));
                } else {
                    b.method(method, HttpRequest.BodyPublishers.noBody());
                }
                HttpResponse<String> resp = http.send(b.build(), HttpResponse.BodyHandlers.ofString());
                if (resp.statusCode() >= 200 && resp.statusCode() < 300) {
                    String body = resp.body() == null ? "" : resp.body();
                    return body.isEmpty() ? Map.of() : Json.parseObject(body);
                }
                if ((resp.statusCode() == 429 || resp.statusCode() >= 500) && attempt < retries) {
                    attempt++;
                    Thread.sleep(250L * (1L << (attempt - 1)));
                    continue;
                }
                throw new ApiException(resp.statusCode(), resp.body(), path);
            } catch (ApiException e) {
                throw e;
            } catch (Exception e) {
                last = new RuntimeException("request failed: " + method + " " + path, e);
                attempt++;
                if (attempt > retries) break;
            }
        }
        throw last == null ? new RuntimeException("request failed") : last;
    }

    public static String buildUrl(String path, Map<String, String> query) {
        if (query == null || query.isEmpty()) return path;
        StringJoiner j = new StringJoiner("&");
        for (Map.Entry<String, String> e : query.entrySet()) {
            if (e.getValue() == null) continue;
            j.add(java.net.URLEncoder.encode(e.getKey(), StandardCharsets.UTF_8) + "=" + java.net.URLEncoder.encode(e.getValue(), StandardCharsets.UTF_8));
        }
        return j.length() == 0 ? path : path + "?" + j;
    }

    public static class ApiException extends RuntimeException {
        public final int status;
        public final String body;
        public final String path;

        public ApiException(int status, String body, String path) {
            super("OmniStack API error " + status + " on " + path);
            this.status = status;
            this.body = body;
            this.path = path;
        }
    }
}
`;
}

function javaJson() {
  return `package omnistack.sdk;

import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/** Minimal JSON parser/writer (stdlib only) used by the generated SDK. */
public final class Json {
    private final String s;
    private int i;

    private Json(String s) { this.s = s; }

    @SuppressWarnings("unchecked")
    public static Map<String, Object> parseObject(String text) {
        Object v = new Json(text).parseValue();
        if (v instanceof Map) return (Map<String, Object>) v;
        return new LinkedHashMap<>();
    }

    private Object parseValue() {
        skip();
        if (i >= s.length()) return null;
        char c = s.charAt(i);
        if (c == '{') return parseObj();
        if (c == '[') return parseArr();
        if (c == '"') return parseStr();
        if (c == 't' && s.startsWith("true", i)) { i += 4; return Boolean.TRUE; }
        if (c == 'f' && s.startsWith("false", i)) { i += 5; return Boolean.FALSE; }
        if (c == 'n' && s.startsWith("null", i)) { i += 4; return null; }
        return parseNum();
    }

    private Map<String, Object> parseObj() {
        Map<String, Object> m = new LinkedHashMap<>();
        i++;
        skip();
        if (i < s.length() && s.charAt(i) == '}') { i++; return m; }
        while (i < s.length()) {
            skip();
            String k = parseStr();
            skip();
            if (i < s.length() && s.charAt(i) == ':') i++;
            Object v = parseValue();
            m.put(k, v);
            skip();
            if (i < s.length() && s.charAt(i) == ',') { i++; continue; }
            if (i < s.length() && s.charAt(i) == '}') { i++; break; }
            break;
        }
        return m;
    }

    private List<Object> parseArr() {
        List<Object> l = new ArrayList<>();
        i++;
        skip();
        if (i < s.length() && s.charAt(i) == ']') { i++; return l; }
        while (i < s.length()) {
            l.add(parseValue());
            skip();
            if (i < s.length() && s.charAt(i) == ',') { i++; continue; }
            if (i < s.length() && s.charAt(i) == ']') { i++; break; }
            break;
        }
        return l;
    }

    private String parseStr() {
        StringBuilder sb = new StringBuilder();
        i++;
        while (i < s.length()) {
            char c = s.charAt(i++);
            if (c == '"') break;
            if (c == '\\\\' && i < s.length()) {
                char e = s.charAt(i++);
                switch (e) {
                    case 'n' -> sb.append('\\n');
                    case 't' -> sb.append('\\t');
                    case 'r' -> sb.append('\\r');
                    case 'u' -> { sb.append((char) Integer.parseInt(s.substring(i, i + 4), 16)); i += 4; }
                    default -> sb.append(e);
                }
            } else sb.append(c);
        }
        return sb.toString();
    }

    private Object parseNum() {
        int st = i;
        while (i < s.length() && "-+0123456789.eE".indexOf(s.charAt(i)) >= 0) i++;
        String n = s.substring(st, i);
        if (n.isEmpty()) return null;
        if (n.contains(".") || n.contains("e") || n.contains("E")) return Double.parseDouble(n);
        return Long.parseLong(n);
    }

    private void skip() { while (i < s.length() && Character.isWhitespace(s.charAt(i))) i++; }
}
`;
}

/* ------------------------------------------------------------------ C# */
function csharpResource(res, eps) {
  const cls = pascal(res.name) + 'Api';
  const out = [];
  out.push('// <auto-generated /> OmniStack C# SDK — resource: ' + res.name);
  out.push('using System.Text.Json;');
  out.push('');
  out.push('namespace OmniStack.Sdk;');
  out.push('');
  out.push(`public sealed class ${cls}`);
  out.push('{');
  out.push('    private readonly OmniStackClient _client;');
  out.push(`    public ${cls}(OmniStackClient client) => _client = client;`);
  out.push('');
  for (const ep of eps) {
    const { q, hasId } = paramList(ep);
    const args = [];
    if (hasId) args.push('string id');
    if (q.length) args.push('Dictionary<string, string?>? query = null');
    if (ep.body) args.push('object? body = null');
    out.push(`    /// <summary>${ep.summary} — ${ep.method} ${ep.path}</summary>`);
    out.push(`    public Task<JsonElement> ${pascal(ep.opName)}Async(${args.join(', ')})`);
    out.push('    {');
    let path = ep.path;
    if (hasId) { out.push(`        var path = "${ep.path}".Replace("{id}", Uri.EscapeDataString(id));`); path = null; }
    else out.push(`        var path = "${ep.path}";`);
    out.push(`        return _client.SendAsync("${ep.method}", path, query, body);`);
    out.push('    }');
    out.push('');
  }
  out.push('}');
  return out.join('\n') + '\n';
}

function csharpClient() {
  return `// <auto-generated /> OmniStack C# SDK client (zero third-party dependencies).
using System.Net.Http.Headers;
using System.Text;
using System.Text.Json;

namespace OmniStack.Sdk;

public sealed class OmniStackException : Exception
{
    public int Status { get; }
    public string Body { get; }
    public string Path { get; }
    public OmniStackException(int status, string body, string path) : base($"OmniStack API error {status} on {path}")
    {
        Status = status; Body = body; Path = path;
    }
}

public sealed class OmniStackClient
{
    private readonly HttpClient _http;
    private readonly string _baseUrl;
    private readonly string _apiKey;
    private readonly int _retries;

    public OmniStackClient(string? baseUrl = null, string? apiKey = null, int retries = 2, HttpClient? http = null)
    {
        _baseUrl = (baseUrl ?? Environment.GetEnvironmentVariable("OMNISTACK_BASE_URL") ?? "http://127.0.0.1:8770").TrimEnd('/');
        _apiKey = apiKey ?? Environment.GetEnvironmentVariable("OMNISTACK_API_KEY") ?? string.Empty;
        _retries = retries;
        _http = http ?? new HttpClient { Timeout = TimeSpan.FromSeconds(20) };
    }

    public static string BuildUrl(string baseUrl, string path, Dictionary<string, string?>? query)
    {
        if (query is null || query.Count == 0) return baseUrl + path;
        var parts = new List<string>();
        foreach (var kv in query)
        {
            if (kv.Value is null) continue;
            parts.Add(Uri.EscapeDataString(kv.Key) + "=" + Uri.EscapeDataString(kv.Value));
        }
        return parts.Count == 0 ? baseUrl + path : baseUrl + path + "?" + string.Join("&", parts);
    }

    public async Task<JsonElement> SendAsync(string method, string path, Dictionary<string, string?>? query = null, object? body = null)
    {
        var url = BuildUrl(_baseUrl, path, query);
        Exception? last = null;
        for (var attempt = 0; attempt <= _retries; attempt++)
        {
            try
            {
                using var req = new HttpRequestMessage(new HttpMethod(method), url);
                req.Headers.Accept.Add(new MediaTypeWithQualityHeaderValue("application/json"));
                if (!string.IsNullOrEmpty(_apiKey)) req.Headers.Authorization = new AuthenticationHeaderValue("Bearer", _apiKey);
                if (body is not null)
                {
                    var json = JsonSerializer.Serialize(body);
                    req.Content = new StringContent(json, Encoding.UTF8, "application/json");
                }
                using var res = await _http.SendAsync(req).ConfigureAwait(false);
                var text = await res.Content.ReadAsStringAsync().ConfigureAwait(false);
                if (res.IsSuccessStatusCode)
                {
                    if (string.IsNullOrWhiteSpace(text)) return JsonDocument.Parse("{}").RootElement.Clone();
                    using var doc = JsonDocument.Parse(text);
                    return doc.RootElement.Clone();
                }
                if (((int)res.StatusCode == 429 || (int)res.StatusCode >= 500) && attempt < _retries)
                {
                    await Task.Delay(250 * (1 << attempt)).ConfigureAwait(false);
                    continue;
                }
                throw new OmniStackException((int)res.StatusCode, text, path);
            }
            catch (OmniStackException) { throw; }
            catch (Exception ex)
            {
                last = ex;
                if (attempt >= _retries) break;
                await Task.Delay(250 * (1 << attempt)).ConfigureAwait(false);
            }
        }
        throw last ?? new InvalidOperationException("request failed: " + method + " " + path);
    }
}
`;
}

module.exports = { jsResource, jsClient, jsIndex, tsResource, tsClient, pyResource, pyClient, pyIndex, goResource, goClient, javaResource, javaClient, javaJson, csharpResource, csharpClient, snake };
