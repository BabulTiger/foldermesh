'use strict';
/** Emitters (part B): php, ruby, rust, kotlin, swift, dart */
const { pascal } = require('./spec.cjs');

function paramList(ep) {
  return { q: ep.params.filter((p) => p !== 'id'), hasId: ep.params.includes('id') };
}

/* ------------------------------------------------------------------ PHP */
function phpResource(res, eps) {
  const cls = pascal(res.name) + 'Api';
  const out = [];
  out.push('<?php');
  out.push('// Auto-generated OmniStack PHP SDK resource: ' + res.name);
  out.push('declare(strict_types=1);');
  out.push('');
  out.push(`final class ${cls}`);
  out.push('{');
  out.push('    private OmniStackClient $client;');
  out.push('');
  out.push('    public function __construct(OmniStackClient $client) { $this->client = $client; }');
  out.push('');
  for (const ep of eps) {
    const { q, hasId } = paramList(ep);
    const args = [];
    if (hasId) args.push('string $id');
    if (ep.body) args.push('array $body');
    if (q.length) args.push('array $query = []');
    out.push(`    /** ${ep.summary} — ${ep.method} ${ep.path} */`);
    out.push(`    public function ${ep.opName}(${args.join(', ')}): array`);
    out.push('    {');
    if (hasId) {
      out.push(`        $path = str_replace('{id}', rawurlencode($id), '${ep.path}');`);
    } else {
      out.push(`        $path = '${ep.path}';`);
    }
    if (q.length) out.push(`        $q = array_intersect_key($query, array_flip([${q.map((x) => `'${x}'`).join(', ')}]));`);
    else out.push('        $q = [];');
    const argStr = [];
    argStr.push('$q');
    if (ep.body) argStr.push('$body');
    out.push(`        return $this->client->request('${ep.method}', $path, ${argStr.join(', ')});`);
    out.push('    }');
    out.push('');
  }
  out.push('}');
  return out.join('\n') + '\n';
}

function phpClient() {
  return `<?php
// Auto-generated OmniStack PHP SDK client (curl based, zero dependencies).
declare(strict_types=1);

class OmniStackException extends RuntimeException
{
    public int $status;
    public mixed $body;
    public string $path;

    public function __construct(int $status, mixed $body, string $path)
    {
        parent::__construct("OmniStack API error {$status} on {$path}");
        $this->status = $status;
        $this->body = $body;
        $this->path = $path;
    }
}

final class OmniStackClient
{
    private string $baseUrl;
    private string $apiKey;
    private int $timeout;
    private int $retries;

    public function __construct(?string $baseUrl = null, ?string $apiKey = null, int $timeout = 15, int $retries = 2)
    {
        $env = getenv('OMNISTACK_BASE_URL');
        $this->baseUrl = rtrim($baseUrl ?? ($env !== false && $env !== '' ? $env : 'http://127.0.0.1:8770'), '/');
        $key = getenv('OMNISTACK_API_KEY');
        $this->apiKey = $apiKey ?? ($key !== false ? $key : '');
        $this->timeout = $timeout;
        $this->retries = $retries;
    }

    public function buildUrl(string $path, array $query = []): string
    {
        $filtered = array_filter($query, static fn($v) => $v !== null && $v !== '');
        return $this->baseUrl . $path . (count($filtered) ? '?' . http_build_query($filtered) : '');
    }

    public function request(string $method, string $path, array $query = [], ?array $body = null): mixed
    {
        $url = $this->buildUrl($path, $query);
        $attempt = 0;
        $last = null;
        while ($attempt <= $this->retries) {
            $ch = curl_init($url);
            $headers = ['Accept: application/json'];
            if ($this->apiKey !== '') $headers[] = 'Authorization: Bearer ' . $this->apiKey;
            curl_setopt($ch, CURLOPT_CUSTOMREQUEST, $method);
            curl_setopt($ch, CURLOPT_RETURNTRANSFER, true);
            curl_setopt($ch, CURLOPT_TIMEOUT, $this->timeout);
            if ($body !== null) {
                $headers[] = 'Content-Type: application/json';
                curl_setopt($ch, CURLOPT_POSTFIELDS, json_encode($body));
            }
            curl_setopt($ch, CURLOPT_HTTPHEADER, $headers);
            $raw = curl_exec($ch);
            $status = (int) curl_getinfo($ch, CURLINFO_HTTP_CODE);
            $err = curl_error($ch);
            curl_close($ch);
            if ($err !== '') {
                $last = new RuntimeException('curl error: ' . $err);
                $attempt++;
                usleep(250000 * (1 << max(0, $attempt - 1)));
                continue;
            }
            $decoded = $raw !== false && $raw !== '' ? json_decode($raw, true) : null;
            if ($status >= 200 && $status < 300) {
                return $decoded ?? [];
            }
            if (($status === 429 || $status >= 500) && $attempt < $this->retries) {
                $attempt++;
                usleep(250000 * (1 << max(0, $attempt - 1)));
                continue;
            }
            throw new OmniStackException($status, $decoded ?? $raw, $path);
        }
        throw $last ?? new RuntimeException('request failed');
    }
}
`;
}

/* ------------------------------------------------------------------ RUBY */
function rubyResource(res, eps) {
  const cls = pascal(res.name) + 'Api';
  const out = [];
  out.push('# Auto-generated OmniStack Ruby SDK resource: ' + res.name);
  out.push('# frozen_string_literal: true');
  out.push('');
  out.push(`class ${cls}`);
  out.push('  def initialize(client)');
  out.push('    @client = client');
  out.push('  end');
  out.push('');
  for (const ep of eps) {
    const { q, hasId } = paramList(ep);
    const args = [];
    if (hasId) args.push('id');
    if (ep.body) args.push('body = nil');
    if (q.length) args.push('params = {}');
    out.push(`  # ${ep.summary} — ${ep.method} ${ep.path}`);
    out.push(`  def ${snake(ep.opName)}(${args.join(', ')})`);
    if (hasId) out.push(`    path = '${ep.path}'.gsub('{id}', ERB::Util.url_encode(id.to_s))`);
    else out.push(`    path = '${ep.path}'`);
    if (q.length) out.push(`    query = params.slice(${q.map((x) => `:${x}`).join(', ')})`);
    else out.push('    query = {}');
    const a = ['query'];
    if (ep.body) a.push('body');
    out.push(`    @client.request('${ep.method}', path, ${a.join(', ')})`);
    out.push('  end');
    out.push('');
  }
  out.push('end');
  return out.join('\n') + '\n';
}

function snake(s) { return String(s).replace(/([a-z0-9])([A-Z])/g, '$1_$2').replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2').toLowerCase(); }

function rubyClient() {
  return `# Auto-generated OmniStack Ruby SDK client (stdlib only: net/http, json, uri).
# frozen_string_literal: true

require 'json'
require 'net/http'
require 'uri'
require 'erb'

class OmniStackError < StandardError
  attr_reader :status, :body, :path

  def initialize(status, body, path)
    super("OmniStack API error #{status} on #{path}")
    @status = status
    @body = body
    @path = path
  end
end

class OmniStackClient
  attr_reader :base_url

  def initialize(base_url = nil, api_key = nil, timeout: 15, retries: 2)
    @base_url = (base_url || ENV['OMNISTACK_BASE_URL'] || 'http://127.0.0.1:8770').sub(%r{/+$}, '')
    @api_key = api_key || ENV['OMNISTACK_API_KEY'] || ''
    @timeout = timeout
    @retries = retries
  end

  def build_url(path, query = {})
    clean = query.reject { |_k, v| v.nil? || v.to_s.empty? }
    clean.empty? ? @base_url + path : @base_url + path + '?' + URI.encode_www_form(clean)
  end

  def request(method, path, query = {}, body = nil)
    uri = URI.parse(build_url(path, query))
    attempt = 0
    last_error = nil
    while attempt <= @retries
      begin
        http = Net::HTTP.new(uri.host, uri.port)
        http.use_ssl = uri.scheme == 'https'
        http.open_timeout = @timeout
        http.read_timeout = @timeout
        klass = case method
                when 'GET' then Net::HTTP::Get
                when 'POST' then Net::HTTP::Post
                when 'PATCH' then Net::HTTP::Patch
                when 'PUT' then Net::HTTP::Put
                when 'DELETE' then Net::HTTP::Delete
                else Net::HTTP::Get
                end
        req = klass.new(uri.request_uri)
        req['Accept'] = 'application/json'
        req['Authorization'] = "Bearer #{@api_key}" unless @api_key.empty?
        if body
          req['Content-Type'] = 'application/json'
          req.body = JSON.generate(body)
        end
        res = http.request(req)
        status = res.code.to_i
        parsed = begin
          res.body.to_s.empty? ? nil : JSON.parse(res.body)
        rescue JSON::ParserError
          res.body
        end
        return parsed if status >= 200 && status < 300

        if (status == 429 || status >= 500) && attempt < @retries
          attempt += 1
          sleep(0.25 * (2**attempt))
          next
        end
        raise OmniStackError.new(status, parsed, path)
      rescue OmniStackError
        raise
      rescue StandardError => e
        last_error = e
        attempt += 1
        break if attempt > @retries

        sleep(0.25 * (2**attempt))
      end
    end
    raise last_error || RuntimeError.new('request failed')
  end
end
`;
}

/* ------------------------------------------------------------------ RUST */
function rustResource(res, eps) {
  const modName = snake(res.name);
  const out = [];
  out.push(`// Auto-generated OmniStack Rust SDK resource: ${res.name}`);
  out.push('#![allow(dead_code, unused_variables)]');
  out.push('use super::Request;');
  out.push('');
  for (const ep of eps) {
    const { q, hasId } = paramList(ep);
    const cap = pascal(ep.opName);
    out.push(`/// ${ep.summary} — ${ep.method} ${ep.path}`);
    out.push('#[derive(Debug, Clone, Default)]');
    out.push(`pub struct ${cap}Params {`);
    if (hasId) out.push('    pub id: String,');
    for (const p of q) out.push(`    pub ${snake(p)}: Option<String>,`);
    if (ep.body) out.push('    pub body: Option<String>,');
    out.push('}');
    out.push('');
    out.push(`impl ${cap}Params {`);
    out.push('    pub fn new() -> Self { Self::default() }');
    if (hasId) out.push(`    pub fn id(mut self, value: &str) -> Self { self.id = value.to_string(); self }`);
    for (const p of q) out.push(`    pub fn ${snake(p)}(mut self, value: &str) -> Self { self.${snake(p)} = Some(value.to_string()); self }`);
    if (ep.body) out.push('    pub fn body(mut self, json: &str) -> Self { self.body = Some(json.to_string()); self }');
    out.push('}');
    out.push('');
    out.push(`pub fn ${snake(ep.opName)}(params: &${cap}Params) -> Request {`);
    out.push('    let mut query: Vec<(String, String)> = Vec::new();');
    for (const p of q) out.push(`    if let Some(v) = &params.${snake(p)} { query.push(("${p}".to_string(), v.clone())); }`);
    let pathExpr;
    if (hasId) pathExpr = `format!("${ep.path.replace('{id}', '{}')}", params.id)`;
    else pathExpr = `"${ep.path}".to_string()`;
    if (ep.body) out.push(`    Request { method: "${ep.method}".to_string(), path: ${pathExpr}, query, body: params.body.clone() }`);
    else out.push(`    Request { method: "${ep.method}".to_string(), path: ${pathExpr}, query, body: None }`);
    out.push('}');
    out.push('');
  }
  out.push(`pub mod ops {`);
  out.push('    use super::*;');
  for (const ep of eps) out.push(`    pub use super::${snake(ep.opName)} as ${snake(ep.opName)}_fn;`);
  out.push('}');
  return out.join('\n') + '\n';
}

function rustClient() {
  return `// Auto-generated OmniStack Rust SDK — request builder (std only, no networking crates).
#![allow(dead_code, unused_variables)]

use std::collections::BTreeMap;
use std::fmt;

/// A prepared API request (method, path, query pairs, optional JSON body).
#[derive(Debug, Clone, Default)]
pub struct Request {
    pub method: String,
    pub path: String,
    pub query: Vec<(String, String)>,
    pub body: Option<String>,
}

impl Request {
    pub fn to_url(&self, base_url: &str) -> String {
        let base = base_url.trim_end_matches('/');
        if self.query.is_empty() {
            format!("{}{}", base, self.path)
        } else {
            let q: Vec<String> = self
                .query
                .iter()
                .map(|(k, v)| format!("{}={}", urlencode(k), urlencode(v)))
                .collect();
            format!("{}{}?{}", base, self.path, q.join("&"))
        }
    }

    pub fn as_curl(&self, base_url: &str) -> String {
        let mut parts = vec!["curl".to_string(), "-sS".to_string(), "-X".to_string(), self.method.clone()];
        if let Some(body) = &self.body {
            parts.push("-H".to_string());
            parts.push("'content-type: application/json'".to_string());
            parts.push("--data-raw".to_string());
            parts.push(format!("'{}'", body.replace('\\'', "'\\\\''")));
        }
        parts.push(format!("'{}'", self.to_url(base_url)));
        parts.join(" ")
    }
}

impl fmt::Display for Request {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{} {}", self.method, self.path)
    }
}

pub fn urlencode(s: &str) -> String {
    let mut out = String::new();
    for b in s.bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => out.push(b as char),
            b' ' => out.push_str("%20"),
            _ => out.push_str(&format!("%{:02X}", b)),
        }
    }
    out
}

/// Minimal JSON string escaper for building request bodies.
pub fn json_stringify_pairs(pairs: &BTreeMap<String, String>) -> String {
    let mut parts: Vec<String> = Vec::new();
    for (k, v) in pairs {
        parts.push(format!("\\"{}\\":\\"{}\\"", escape(k), escape(v)));
    }
    format!("{{{}}}", parts.join(","))
}

pub fn escape(s: &str) -> String {
    let mut out = String::new();
    for c in s.chars() {
        match c {
            '"' => out.push_str("\\\\\\""),
            '\\\\' => out.push_str("\\\\\\\\"),
            '\\n' => out.push_str("\\\\n"),
            '\\t' => out.push_str("\\\\t"),
            _ => out.push(c),
        }
    }
    out
}
`;
}

function rustLib(resources) {
  const out = [];
  out.push('// Auto-generated OmniStack Rust SDK — module root.');
  out.push('#![allow(dead_code, unused_variables)]');
  out.push('');
  out.push('pub mod client;');
  out.push('pub use client::*;');
  out.push('');
  for (const r of resources) out.push(`pub mod ${snake(r.name)};`);
  out.push('');
  out.push('pub const API_VERSION: &str = "1.0.0";');
  return out.join('\n') + '\n';
}

/* ------------------------------------------------------------------ KOTLIN */
function kotlinResource(res, eps) {
  const cls = pascal(res.name) + 'Api';
  const out = [];
  out.push(`// Auto-generated OmniStack Kotlin SDK resource: ${res.name}`);
  out.push('package omnistack.sdk.resources');
  out.push('');
  out.push('import omnistack.sdk.OmniStackClient');
  out.push('');
  out.push(`class ${cls}(private val client: OmniStackClient) {`);
  for (const ep of eps) {
    const { q, hasId } = paramList(ep);
    const args = [];
    if (hasId) args.push('id: String');
    if (q.length) args.push(`params: Map<String, String?> = emptyMap()`);
    if (ep.body) args.push('body: Map<String, Any?>? = null');
    out.push(`    /** ${ep.summary} — ${ep.method} ${ep.path} */`);
    out.push(`    fun ${ep.opName}(${args.join(', ')}): Map<String, Any?> {`);
    if (hasId) out.push(`        val path = "${ep.path}".replace("{id}", java.net.URLEncoder.encode(id, "UTF-8"))`);
    else out.push(`        val path = "${ep.path}"`);
    if (q.length) out.push(`        val query = params.filterKeys { it in setOf(${q.map((x) => `"${x}"`).join(', ')}) }.mapValues { it.value ?: "" }`);
    else out.push('        val query = emptyMap<String, String>()');
    out.push(`        return client.request("${ep.method}", path, query, body)`);
    out.push('    }');
    out.push('');
  }
  out.push('}');
  return out.join('\n') + '\n';
}

function kotlinClient() {
  return `// Auto-generated OmniStack Kotlin SDK client (java.net.http).
package omnistack.sdk

import java.net.URI
import java.net.URLEncoder
import java.net.http.HttpClient
import java.net.http.HttpRequest
import java.net.http.HttpResponse
import java.time.Duration

class OmniStackException(val status: Int, val body: String, val path: String) : RuntimeException("OmniStack API error $status on $path")

class OmniStackClient(
    baseUrl: String? = null,
    apiKey: String? = null,
    private val retries: Int = 2,
) {
    val baseUrl: String = (baseUrl ?: System.getenv("OMNISTACK_BASE_URL") ?: "http://127.0.0.1:8770").trimEnd('/')
    private val apiKey: String = apiKey ?: System.getenv("OMNISTACK_API_KEY") ?: ""
    private val http: HttpClient = HttpClient.newBuilder().connectTimeout(Duration.ofSeconds(10)).build()

    private fun encode(v: String): String = URLEncoder.encode(v, "UTF-8")

    fun buildUrl(path: String, query: Map<String, String?>): String {
        val q = query.filterValues { !it.isNullOrEmpty() }.entries.joinToString("&") { "\${encode(it.key)}=\${encode(it.value ?: "")}" }
        return if (q.isEmpty()) baseUrl + path else baseUrl + path + "?" + q
    }

    fun request(method: String, path: String, query: Map<String, String?> = emptyMap(), body: Map<String, Any?>? = null): Map<String, Any?> {
        val url = buildUrl(path, query)
        var attempt = 0
        var last: Exception? = null
        while (attempt <= retries) {
            try {
                val builder = HttpRequest.newBuilder(URI.create(url)).timeout(Duration.ofSeconds(20)).header("Accept", "application/json")
                if (apiKey.isNotEmpty()) builder.header("Authorization", "Bearer $apiKey")
                if (body != null) {
                    builder.header("Content-Type", "application/json")
                    builder.method(method, HttpRequest.BodyPublishers.ofString(toJson(body)))
                } else {
                    builder.method(method, HttpRequest.BodyPublishers.noBody())
                }
                val resp = http.send(builder.build(), HttpResponse.BodyHandlers.ofString())
                if (resp.statusCode() in 200..299) {
                    return emptyMap()
                }
                if ((resp.statusCode() == 429 || resp.statusCode() >= 500) && attempt < retries) {
                    attempt++
                    Thread.sleep(250L * (1L shl (attempt - 1)))
                    continue
                }
                throw OmniStackException(resp.statusCode(), resp.body() ?: "", path)
            } catch (e: OmniStackException) {
                throw e
            } catch (e: Exception) {
                last = e
                attempt++
                if (attempt > retries) break
                Thread.sleep(250L * (1L shl (attempt - 1)))
            }
        }
        throw last ?: RuntimeException("request failed: $method $path")
    }

    private fun toJson(v: Any?): String = when (v) {
        null -> "null"
        is String -> "\\"" + v.replace("\\\\", "\\\\\\\\").replace("\\"", "\\\\\\"") + "\\""
        is Number, is Boolean -> v.toString()
        is Map<*, *> -> v.entries.joinToString(",", "{", "}") { "\${toJson(it.key.toString())}:\${toJson(it.value)}" }
        is List<*> -> v.joinToString(",", "[", "]") { toJson(it) }
        else -> toJson(v.toString())
    }
}
`;
}

/* ------------------------------------------------------------------ SWIFT */
function swiftResource(res, eps) {
  const cls = pascal(res.name) + 'Api';
  const out = [];
  out.push(`// Auto-generated OmniStack Swift SDK resource: ${res.name}`);
  out.push('import Foundation');
  out.push('');
  out.push(`public final class ${cls} {`);
  out.push('    private let client: OmniStackClient');
  out.push('    public init(client: OmniStackClient) { self.client = client }');
  out.push('');
  for (const ep of eps) {
    const { q, hasId } = paramList(ep);
    const args = [];
    if (hasId) args.push('id: String');
    if (q.length) args.push('query: [String: String] = [:]');
    if (ep.body) args.push('body: [String: Any]? = nil');
    out.push(`    /// ${ep.summary} — ${ep.method} ${ep.path}`);
    out.push(`    public func ${ep.opName}(${args.join(', ')}) async throws -> [String: Any] {`);
    if (hasId) out.push(`        let path = "${ep.path}".replacingOccurrences(of: "{id}", with: id.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? id)`);
    else out.push(`        let path = "${ep.path}"`);
    if (q.length) out.push(`        let q = query.filter { [${q.map((x) => `"${x}"`).join(', ')}].contains($0.key) }`);
    else out.push('        let q: [String: String] = [:]');
    const extra = ep.body ? 'body: body' : 'body: nil';
    out.push(`        return try await client.request(method: "${ep.method}", path: path, query: q, ${extra})`);
    out.push('    }');
    out.push('');
  }
  out.push('}');
  return out.join('\n') + '\n';
}

function swiftClient() {
  return `// Auto-generated OmniStack Swift SDK client (URLSession, Foundation only).
import Foundation

public enum OmniStackError: Error {
    case http(status: Int, body: String, path: String)
    case invalidResponse
}

public final class OmniStackClient {
    public let baseUrl: String
    private let apiKey: String
    private let retries: Int

    public init(baseUrl: String? = nil, apiKey: String? = nil, retries: Int = 2) {
        let envBase = ProcessInfo.processInfo.environment["OMNISTACK_BASE_URL"] ?? "http://127.0.0.1:8770"
        self.baseUrl = (baseUrl ?? envBase).hasSuffix("/") ? String((baseUrl ?? envBase).dropLast()) : (baseUrl ?? envBase)
        self.apiKey = apiKey ?? ProcessInfo.processInfo.environment["OMNISTACK_API_KEY"] ?? ""
        self.retries = retries
    }

    private func buildUrl(_ path: String, _ query: [String: String]) -> URL? {
        var comps = URLComponents(string: baseUrl + path)
        if !query.isEmpty {
            comps?.queryItems = query.filter { !$0.value.isEmpty }.map { URLQueryItem(name: $0.key, value: $0.value) }
        }
        return comps?.url
    }

    public func request(method: String, path: String, query: [String: String] = [:], body: [String: Any]? = nil) async throws -> [String: Any] {
        guard let url = buildUrl(path, query) else { throw OmniStackError.invalidResponse }
        var attempt = 0
        var lastError: Error?
        while attempt <= retries {
            var req = URLRequest(url: url)
            req.httpMethod = method
            req.timeoutInterval = 20
            req.setValue("application/json", forHTTPHeaderField: "Accept")
            if !apiKey.isEmpty { req.setValue("Bearer \\(apiKey)", forHTTPHeaderField: "Authorization") }
            if let body = body {
                req.setValue("application/json", forHTTPHeaderField: "Content-Type")
                req.httpBody = try? JSONSerialization.data(withJSONObject: body, options: [])
            }
            do {
                let (data, response) = try await URLSession.shared.data(for: req)
                let status = (response as? HTTPURLResponse)?.statusCode ?? 0
                let text = String(data: data, encoding: .utf8) ?? ""
                if status >= 200 && status < 300 {
                    if text.isEmpty { return [:] }
                    if let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any] { return obj }
                    return ["raw": text]
                }
                if (status == 429 || status >= 500) && attempt < retries {
                    attempt += 1
                    try? await Task.sleep(nanoseconds: UInt64(250_000_000 * (1 << (attempt - 1))))
                    continue
                }
                throw OmniStackError.http(status: status, body: text, path: path)
            } catch let err as OmniStackError {
                throw err
            } catch {
                lastError = error
                attempt += 1
                if attempt > retries { break }
                try? await Task.sleep(nanoseconds: UInt64(250_000_000 * (1 << (attempt - 1))))
            }
        }
        throw lastError ?? OmniStackError.invalidResponse
    }
}
`;
}

/* ------------------------------------------------------------------ DART */
function dartResource(res, eps) {
  const cls = pascal(res.name) + 'Api';
  const out = [];
  out.push(`// Auto-generated OmniStack Dart SDK resource: ${res.name}`);
  out.push("import '../client.dart';");
  out.push('');
  out.push(`class ${cls} {`);
  out.push('  final OmniStackClient client;');
  out.push(`  ${cls}(this.client);`);
  out.push('');
  for (const ep of eps) {
    const { q, hasId } = paramList(ep);
    const args = [];
    if (hasId) args.push('String id');
    if (q.length) args.push('Map<String, String>? query');
    if (ep.body) args.push('Map<String, dynamic>? body');
    out.push(`  /// ${ep.summary} — ${ep.method} ${ep.path}`);
    out.push(`  Future<Map<String, dynamic>> ${ep.opName}(${args.join(', ')}) async {`);
    if (hasId) out.push(`    final path = "${ep.path}".replaceAll("{id}", Uri.encodeComponent(id));`);
    else out.push(`    final path = "${ep.path}";`);
    if (q.length) out.push(`    final q = <String, String>{}; if (query != null) { for (final k in [${q.map((x) => `"${x}"`).join(', ')}]) { if (query[k] != null) q[k] = query[k]!; } }`);
    else out.push('    final q = <String, String>{};');
    out.push(`    return client.request("${ep.method}", path, query: q, body: ${ep.body ? 'body' : 'null'});`);
    out.push('  }');
    out.push('');
  }
  out.push('}');
  return out.join('\n') + '\n';
}

function dartClient() {
  return `// Auto-generated OmniStack Dart SDK client (dart:io, dart:convert).
import 'dart:async';
import 'dart:convert';
import 'dart:io';

class OmniStackException implements Exception {
  final int status;
  final dynamic body;
  final String path;
  OmniStackException(this.status, this.body, this.path);
  @override
  String toString() => 'OmniStackException($status, $path)';
}

class OmniStackClient {
  final String baseUrl;
  final String apiKey;
  final int retries;
  final Duration timeout;
  OmniStackClient({String? baseUrl, String? apiKey, this.retries = 2, this.timeout = const Duration(seconds: 20)})
      : baseUrl = (baseUrl ?? Platform.environment['OMNISTACK_BASE_URL'] ?? 'http://127.0.0.1:8770').replaceAll(RegExp(r'/+$'), ''),
        apiKey = apiKey ?? Platform.environment['OMNISTACK_API_KEY'] ?? '';

  String buildUrl(String path, Map<String, String> query) {
    final clean = Map<String, String>.fromEntries(query.entries.where((e) => e.value.isNotEmpty).map((e) => MapEntry(Uri.encodeQueryComponent(e.key), Uri.encodeQueryComponent(e.value))));
    if (clean.isEmpty) return baseUrl + path;
    final qs = clean.entries.map((e) => '\${e.key}=\${e.value}').join('&');
    return '\$baseUrl\$path?\$qs';
  }

  Future<Map<String, dynamic>> request(String method, String path, {Map<String, String> query = const {}, Map<String, dynamic>? body}) async {
    final url = Uri.parse(buildUrl(path, query));
    final client = HttpClient();
    try {
      var attempt = 0;
      dynamic lastError;
      while (attempt <= retries) {
        try {
          final req = await client.openUrl(method, url);
          req.headers.set('Accept', 'application/json');
          if (apiKey.isNotEmpty) req.headers.set('Authorization', 'Bearer \$apiKey');
          if (body != null) {
            req.headers.set('Content-Type', 'application/json');
            req.add(utf8.encode(jsonEncode(body)));
          }
          final resp = await req.close();
          final text = await resp.transform(utf8.decoder).join();
          if (resp.statusCode >= 200 && resp.statusCode < 300) {
            if (text.isEmpty) return {};
            final decoded = jsonDecode(text);
            return decoded is Map<String, dynamic> ? decoded : {'data': decoded};
          }
          if ((resp.statusCode == 429 || resp.statusCode >= 500) && attempt < retries) {
            attempt++;
            await Future<void>.delayed(Duration(milliseconds: 250 * (1 << (attempt - 1))));
            continue;
          }
          throw OmniStackException(resp.statusCode, text, path);
        } on OmniStackException {
          rethrow;
        } catch (e) {
          lastError = e;
          attempt++;
          if (attempt > retries) break;
          await Future<void>.delayed(Duration(milliseconds: 250 * (1 << (attempt - 1))));
        }
      }
      throw lastError ?? Exception('request failed');
    } finally {
      client.close(force: true);
    }
  }
}
`;
}

module.exports = { phpResource, phpClient, rubyResource, rubyClient, rustResource, rustClient, rustLib, kotlinResource, kotlinClient, swiftResource, swiftClient, dartResource, dartClient, snake };
