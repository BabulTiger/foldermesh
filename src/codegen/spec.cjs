'use strict';
/** OmniStack API spec — deterministic definition of resources × operations (used by SDK codegen + spec/openapi.json). */

const RESOURCES = [
  'datasets', 'sources', 'documents', 'collections', 'jobs', 'reports', 'queries', 'dashboards',
  'alerts', 'users', 'teams', 'roles', 'tokens', 'webhooks', 'schedules', 'pipelines',
  'transforms', 'indexes', 'models', 'embeddings', 'clusters', 'keywords', 'tags', 'annotations',
  'exports', 'imports', 'connectors', 'credentials', 'audit_logs', 'billing', 'plans', 'usage',
  'notifications', 'comments', 'favorites', 'shares', 'templates', 'workspaces', 'projects', 'environments',
  'secrets', 'monitors', 'incidents', 'logs', 'metrics', 'events', 'searches', 'recommendations', 'feedback',
  'experiments', 'evaluations', 'prompts', 'agents', 'runs', 'artifacts', 'snapshots', 'backups', 'retries',
  'queues', 'workers', 'caches', 'sessions', 'api_keys', 'permissions', 'invites', 'orgs', 'groups', 'labels',
  'reviews', 'approvals', 'playbooks', 'workflows', 'triggers', 'filters', 'saved_views', 'segments', 'cohorts',
];

// Namespaced resource sets so the SDK covers the full "universal platform" surface:
// base resources + 9 namespaces (v2, beta, internal, partner, admin, legacy, analytics, sandbox, edge).
const NAMESPACES = ['v2', 'beta', 'internal', 'partner', 'admin', 'legacy', 'analytics', 'sandbox', 'edge'];
const BASE_RESOURCES = RESOURCES.slice();
for (const ns of NAMESPACES) for (const r of BASE_RESOURCES) RESOURCES.push(ns + '_' + r);

function singularOf(name) {
  if (name.endsWith('ies')) return name.slice(0, -3) + 'y';
  if (name.endsWith('ses')) return name.slice(0, -2);
  if (name.endsWith('s')) return name.slice(0, -1);
  return name;
}
function pascal(s) {
  return String(s).split(/[_\-\s]+/).filter(Boolean).map((w) => w[0].toUpperCase() + w.slice(1)).join('');
}
function camel(s) {
  const p = pascal(s);
  return p ? p[0].toLowerCase() + p.slice(1) : p;
}

const OPS = [
  { op: 'list', method: 'GET', pathSuffix: '', summary: 'List', params: ['limit', 'offset', 'sort', 'q'], body: null, returns: 'page' },
  { op: 'get', method: 'GET', pathSuffix: '/{id}', summary: 'Get one', params: ['id'], body: null, returns: 'item', idInPath: true },
  { op: 'create', method: 'POST', pathSuffix: '', summary: 'Create', params: [], body: 'item', returns: 'item' },
  { op: 'update', method: 'PATCH', pathSuffix: '/{id}', summary: 'Update', params: ['id'], body: 'item', returns: 'item', idInPath: true },
  { op: 'delete', method: 'DELETE', pathSuffix: '/{id}', summary: 'Delete', params: ['id'], body: null, returns: 'deleted', idInPath: true },
  { op: 'search', method: 'GET', pathSuffix: '/search', summary: 'Search', params: ['q', 'limit'], body: null, returns: 'page' },
  { op: 'export', method: 'POST', pathSuffix: '/export', summary: 'Export', params: [], body: 'export', returns: 'export' },
  { op: 'stats', method: 'GET', pathSuffix: '/stats', summary: 'Stats', params: [], body: null, returns: 'stats' },
  { op: 'validate', method: 'POST', pathSuffix: '/validate', summary: 'Validate', params: [], body: 'item', returns: 'validate' },
  { op: 'bulkCreate', method: 'POST', pathSuffix: '/bulk', summary: 'Bulk create', params: [], body: 'bulk', returns: 'bulkResult' },
  { op: 'history', method: 'GET', pathSuffix: '/{id}/history', summary: 'History', params: ['id', 'limit'], body: null, returns: 'history', idInPath: true },
  { op: 'clone', method: 'POST', pathSuffix: '/{id}/clone', summary: 'Clone', params: ['id'], body: 'clone', returns: 'item', idInPath: true },
];

function buildSpec() {
  const resources = [];
  const endpoints = [];
  for (const r of RESOURCES) {
    const sing = singularOf(r);
    const S = pascal(sing);
    const R = pascal(r);
    const fields = [
      { name: 'id', type: 'string' },
      { name: 'name', type: 'string' },
      { name: 'description', type: 'string' },
      { name: 'tags', type: 'string[]' },
      { name: 'status', type: 'string', enum: ['active', 'paused', 'archived', 'draft'] },
      { name: 'owner', type: 'string' },
      { name: r + 'Type', type: 'string' },
      { name: 'createdAt', type: 'string' },
      { name: 'updatedAt', type: 'string' },
    ];
    resources.push({ name: r, singular: sing, title: R, fields });
    for (const o of OPS) {
      const path = '/api/v1/' + r + o.pathSuffix.replace('{id}', '{id}');
      endpoints.push({
        id: r + '.' + o.op,
        resource: r, resourceTitle: R, singular: sing, singularTitle: S,
        op: o.op, method: o.method, path,
        opName: o.op + R,
        summary: o.summary + ' ' + r,
        params: o.params, idInPath: !!o.idInPath, body: o.body, returns: o.returns,
      });
    }
  }
  return { name: 'OmniStack Data Intelligence API', version: '1.0.0', baseUrl: 'http://127.0.0.1:8770', resources, endpoints };
}

module.exports = { buildSpec, RESOURCES, OPS, pascal, camel, singularOf };
