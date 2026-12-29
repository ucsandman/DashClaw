#!/usr/bin/env node

import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { discoverApiRoutes } from './lib/api-route-inventory.mjs';

// The spec's info.version is the platform version, which comes from the one
// resolver (scripts/release/lib/versions.cjs), never from a literal or a
// manifest: package.json on main holds only a placeholder.
const require = createRequire(import.meta.url);
const { resolveVersions } = require('./release/lib/versions.cjs');

const METHODS_WITH_BODY = new Set(['POST', 'PUT', 'PATCH']);

export function getOpenApiOutputPath(rootDir = process.cwd()) {
  return path.join(rootDir, 'docs', 'openapi', 'critical-stable.openapi.json');
}

function extractPathParams(openApiPath) {
  const params = [];
  const re = /\{([^}]+)\}/g;
  let match;
  while ((match = re.exec(openApiPath)) !== null) {
    params.push({
      name: match[1],
      in: 'path',
      required: true,
      schema: { type: 'string' },
      description: `Path parameter: ${match[1]}`,
    });
  }
  return params;
}

function buildOperation(openApiPath, method, maturity) {
  const tag = (openApiPath.split('/')[2] || 'api').replace(/[^a-zA-Z0-9_-]/g, '');
  const operationId = `${method.toLowerCase()}_${openApiPath
    .replace(/^\/+/, '')
    .replace(/[{}]/g, '')
    .replace(/[^a-zA-Z0-9/]/g, '')
    .replace(/\//g, '_')}`;

  const operation = {
    operationId,
    tags: [tag],
    summary: `${method} ${openApiPath}`,
    parameters: extractPathParams(openApiPath),
    security: [{ ApiKeyAuth: [] }],
    'x-api-maturity': maturity,
    responses: {
      200: {
        description: 'Successful response',
        content: {
          'application/json': {
            schema: {
              type: 'object',
              additionalProperties: true,
            },
          },
        },
      },
      400: { description: 'Validation or request error' },
      401: { description: 'Authentication required' },
      403: { description: 'Forbidden' },
      500: { description: 'Internal server error' },
    },
  };

  if (method === 'POST') {
    operation.responses[201] = { description: 'Created' };
    operation.responses[202] = { description: 'Accepted' };
  }

  if (METHODS_WITH_BODY.has(method)) {
    operation.requestBody = {
      required: true,
      content: {
        'application/json': {
          schema: {
            type: 'object',
            additionalProperties: true,
          },
        },
      },
    };
  }

  // These fields extend existing requests; keep the rest of each legacy
  // payload open until the complete endpoint schema is modeled.
  if (openApiPath === '/api/guard' && method === 'POST') {
    operation.parameters.push({
      name: 'record', in: 'query', required: false,
      schema: { type: 'boolean' },
      description: 'Persist the guard decision and eligible action.',
    });
    operation.requestBody.content['application/json'].schema.properties = {
      approval_window_seconds: {
        type: 'integer', minimum: 1, maximum: 604800,
        description: 'Opt in to a durable approval request when recording a concrete action.',
      },
      task_id: { type: 'string', maxLength: 128 },
      act: { type: 'object', additionalProperties: true },
    };
    operation.responses[200].content['application/json'].schema.properties = {
      approval_mode: { type: 'string', enum: ['durable'] },
      approval_expires_at: { type: 'string', format: 'date-time' },
      strict_execution_claim: { type: 'boolean', description: 'Execution requires a confirmed claim even when guard allows the action.' },
    };
  }
  if (openApiPath === '/api/actions' && method === 'GET') {
    operation.responses[200].content['application/json'].schema.properties = {
      actions: {
        type: 'array', items: {
          type: 'object', additionalProperties: true,
          properties: {
            approval_preview: {
              type: 'object', description: 'Present on pending-approval list items.',
              properties: {
                request_id: { type: 'string', nullable: true, description: 'Exact recorded action ID.' },
                choices: {
                  type: 'array',
                  description: 'Available review actions. Grant choices open a server preview without asserting eligibility.',
                  items: { oneOf: [
                    { type: 'object', required: ['decision'], properties: { decision: { type: 'string', enum: ['approve_once'] } } },
                    { type: 'object', required: ['decision'], properties: { decision: { type: 'string', enum: ['deny'] } } },
                    { type: 'object', required: ['decision', 'mode'], properties: {
                      decision: { type: 'string', enum: ['preview_grant'] },
                      mode: { type: 'string', enum: ['duration', 'task'] },
                    } },
                  ] },
                },
                summary: { type: 'string' },
                confidence: { type: 'string' },
                intent: { type: 'string', nullable: true },
                target: { type: 'string', nullable: true },
                consequences: { type: 'array', items: { type: 'string' } },
                reversibility: { type: 'string', enum: ['reversible', 'irreversible', 'unknown'] },
                reason: { type: 'string', nullable: true },
                evidence: { type: 'array', items: {
                  type: 'object', properties: {
                    kind: { type: 'string', enum: ['command', 'tool', 'diff', 'record'] },
                    source: { type: 'string', enum: ['guard', 'agent'] },
                    text: { type: 'string' },
                    redacted: { type: 'boolean' },
                    incomplete: { type: 'boolean' },
                  },
                } },
              },
            },
            approval_task: { type: 'object', nullable: true, properties: {
              id: { type: 'string' }, revision: { type: 'string' },
            } },
          },
        },
      },
    };
  }
  if (openApiPath === '/api/actions/{actionId}' && method === 'GET') {
    operation.responses[200].content['application/json'].schema.properties = {
      action: {
        type: 'object', additionalProperties: true,
        properties: {
          approval_mode: { type: 'string', enum: ['durable'] },
          approval_expires_at: { type: 'string', format: 'date-time', nullable: true },
        },
      },
    };
  }
  if (openApiPath === '/api/actions/{actionId}' && method === 'PATCH') {
    operation.requestBody.content['application/json'].schema.properties = {
      claim_execution: { type: 'boolean' },
      attempt_id: { type: 'string' },
      act: { type: 'object', additionalProperties: true },
      guard_context: {
        type: 'object', additionalProperties: true,
        description: 'Current guard inputs for a durable execution claim.',
        properties: {
          action_type: { type: 'string' },
          declared_goal: { type: 'string' },
          task_id: { type: 'string', maxLength: 128 },
        },
      },
    };
    operation.responses[200].content['application/json'].schema.properties = {
      approval_mode: { type: 'string', enum: ['durable'] },
      strict_execution_claim: { type: 'boolean' },
    };
    operation.responses[409] = { description: 'Execution claim conflicts with an existing attempt or action state' };
    operation.responses[422] = {
      description: 'Execution claim was refused without authorizing an effect',
      content: { 'application/json': { schema: {
        type: 'object', additionalProperties: true,
        properties: {
          code: { type: 'string', enum: ['EXECUTION_CLAIM_UNAVAILABLE', 'STRICT_EXECUTION_CLAIM_REFUSED'] },
          claim_reason: { type: 'string' },
          strict_execution_claim: { type: 'boolean' },
        },
      } } },
    };
  }

  return operation;
}

function sortObjectDeep(value) {
  if (Array.isArray(value)) return value.map(sortObjectDeep);
  if (value && typeof value === 'object') {
    const out = {};
    for (const key of Object.keys(value).sort()) {
      out[key] = sortObjectDeep(value[key]);
    }
    return out;
  }
  return value;
}

export async function generateOpenApiSpec(rootDir = process.cwd(), { version } = {}) {
  const specVersion = version || resolveVersions(rootDir).versions.platform;
  const routes = await discoverApiRoutes(rootDir);
  const stableRoutes = routes.filter((route) => route.maturity === 'stable');
  const paths = {};

  for (const route of stableRoutes) {
    if (!paths[route.path]) paths[route.path] = {};
    for (const method of route.methods) {
      paths[route.path][method.toLowerCase()] = buildOperation(route.path, method, route.maturity);
    }
  }

  return {
    openapi: '3.0.3',
    info: {
      title: 'DashClaw Critical Stable API',
      version: specVersion,
      description:
        'Generated OpenAPI spec for critical stable DashClaw endpoints. Source: app/api/**/route.js',
    },
    servers: [{ url: '/' }],
    security: [{ ApiKeyAuth: [] }],
    components: {
      securitySchemes: {
        ApiKeyAuth: {
          type: 'apiKey',
          in: 'header',
          name: 'x-api-key',
        },
      },
    },
    paths: sortObjectDeep(paths),
  };
}

export function serializeOpenApiSpec(spec) {
  return `${JSON.stringify(spec, null, 2)}\n`;
}

export async function writeOpenApiSpec(rootDir = process.cwd(), options = {}) {
  const spec = await generateOpenApiSpec(rootDir, options);
  const outputPath = getOpenApiOutputPath(rootDir);
  await fs.mkdir(path.dirname(outputPath), { recursive: true });
  await fs.writeFile(outputPath, serializeOpenApiSpec(spec), 'utf8');
  return outputPath;
}

async function main() {
  const rootDir = process.cwd();
  const outputPath = await writeOpenApiSpec(rootDir);
  console.log(`OpenAPI spec written to ${path.relative(rootDir, outputPath)}`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(`OpenAPI generation failed: ${err.message}`);
    process.exitCode = 1;
  });
}
