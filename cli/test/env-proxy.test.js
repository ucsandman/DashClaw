// cli/test/env-proxy.test.js
//
// Tests for cli/lib/env-proxy.js: making the CLI's own downloads follow
// HTTPS_PROXY the way npm already does.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';

import {
  RESTART_MARK,
  envProxyPlan,
  nodeReadsEnvProxy,
  proxyConfigured,
  proxyHint,
  restartWithEnvProxy,
  withLoopbackBypass,
  withQuietProxyWarning,
} from '../lib/env-proxy.js';

describe('proxyConfigured', () => {
  test('any of the four variables counts', () => {
    for (const name of ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy']) {
      assert.equal(proxyConfigured({ [name]: 'http://proxy:3128' }), true, name);
    }
  });

  test('none set, or set to nothing, does not', () => {
    assert.equal(proxyConfigured({}), false);
    assert.equal(proxyConfigured({ HTTPS_PROXY: '' }), false);
  });
});

describe('nodeReadsEnvProxy', () => {
  test('from 22.21 and from 24.0', () => {
    for (const version of ['22.21.0', '22.24.0', '24.0.0', '24.11.1', '26.1.0']) {
      assert.equal(nodeReadsEnvProxy(version), true, version);
    }
  });

  test('not before, and not on 23', () => {
    for (const version of ['18.20.4', '20.19.0', '22.20.0', '22.0.0', '23.11.0']) {
      assert.equal(nodeReadsEnvProxy(version), false, version);
    }
  });
});

describe('withLoopbackBypass', () => {
  test('adds this machine to an empty list', () => {
    assert.equal(withLoopbackBypass(''), 'localhost,127.0.0.1,::1');
  });

  test('keeps what was there and adds only what is missing', () => {
    assert.equal(withLoopbackBypass('.corp.example, localhost'), '.corp.example,localhost,127.0.0.1,::1');
  });

  test('a star already covers everything', () => {
    assert.equal(withLoopbackBypass('*'), '*');
  });
});

describe('envProxyPlan', () => {
  const node = '22.24.0';

  test('no proxy: nothing to do', () => {
    assert.deepEqual(envProxyPlan({ env: {}, nodeVersion: node }), { action: 'none' });
  });

  test('a proxy on a Node that can use it: restart with the switch on and loopback bypassed', () => {
    const plan = envProxyPlan({ env: { HTTPS_PROXY: 'http://proxy:3128', PATH: '/bin' }, nodeVersion: node });
    assert.equal(plan.action, 'restart');
    assert.equal(plan.env.NODE_USE_ENV_PROXY, '1');
    assert.equal(plan.env[RESTART_MARK], '1');
    assert.equal(plan.env.NO_PROXY, 'localhost,127.0.0.1,::1');
    assert.equal(plan.env.no_proxy, plan.env.NO_PROXY);
    assert.equal(plan.env.HTTPS_PROXY, 'http://proxy:3128');
    assert.equal(plan.env.PATH, '/bin');
    assert.equal(plan.env.NODE_OPTIONS, '--disable-warning=UNDICI-EHPA');
  });

  test('keeps the NODE_OPTIONS already there and adds the quiet flag once', () => {
    assert.equal(withQuietProxyWarning('--max-old-space-size=4096'), '--max-old-space-size=4096 --disable-warning=UNDICI-EHPA');
    assert.equal(withQuietProxyWarning('--disable-warning=UNDICI-EHPA'), '--disable-warning=UNDICI-EHPA');
    assert.equal(withQuietProxyWarning(undefined), '--disable-warning=UNDICI-EHPA');
  });

  test('the lower case NO_PROXY is honoured when it is the only one', () => {
    const plan = envProxyPlan({ env: { https_proxy: 'http://proxy:3128', no_proxy: 'internal.example' }, nodeVersion: node });
    assert.equal(plan.env.NO_PROXY, 'internal.example,localhost,127.0.0.1,::1');
  });

  test('never restarts twice', () => {
    const first = envProxyPlan({ env: { HTTPS_PROXY: 'http://proxy:3128' }, nodeVersion: node });
    assert.deepEqual(envProxyPlan({ env: first.env, nodeVersion: node }), { action: 'none' });
  });

  test('leaves alone a process the user already started with the switch on', () => {
    const env = { HTTPS_PROXY: 'http://proxy:3128', NODE_USE_ENV_PROXY: '1' };
    assert.deepEqual(envProxyPlan({ env, nodeVersion: node }), { action: 'none' });
  });

  test('a proxy on an older Node: say so, do not restart', () => {
    assert.deepEqual(envProxyPlan({ env: { HTTPS_PROXY: 'http://proxy:3128' }, nodeVersion: '20.19.0' }), { action: 'unsupported' });
  });
});

describe('proxyHint', () => {
  test('names the proxy and the Node that would work, only when that is the likely cause', () => {
    assert.match(proxyHint({ env: { HTTPS_PROXY: 'http://proxy:3128' }, nodeVersion: '20.19.0' }), /Node 20\.19\.0 cannot.*22\.21/);
    assert.equal(proxyHint({ env: { HTTPS_PROXY: 'http://proxy:3128' }, nodeVersion: '22.24.0' }), '');
    assert.equal(proxyHint({ env: {}, nodeVersion: '20.19.0' }), '');
  });
});

describe('restartWithEnvProxy', () => {
  function fakeProcess({ isTTY = false } = {}) {
    const proc = new EventEmitter();
    proc.stdin = { isTTY };
    proc.exits = [];
    proc.exit = (code) => { proc.exits.push(code); };
    return proc;
  }

  function fakeSpawn() {
    const calls = [];
    const child = new EventEmitter();
    child.kills = [];
    child.kill = (signal) => { child.kills.push(signal); };
    const spawn = (command, args, options) => { calls.push({ command, args, options }); return child; };
    return { spawn, calls, child };
  }

  test('does nothing when the plan is not a restart', () => {
    const { spawn, calls } = fakeSpawn();
    assert.equal(restartWithEnvProxy({ plan: { action: 'none' }, spawn, proc: fakeProcess() }), false);
    assert.equal(restartWithEnvProxy({ plan: { action: 'unsupported' }, spawn, proc: fakeProcess() }), false);
    assert.equal(calls.length, 0);
  });

  test('starts the same command again with the planned environment and mirrors its exit code', () => {
    const { spawn, calls, child } = fakeSpawn();
    const proc = fakeProcess();
    const plan = { action: 'restart', env: { NODE_USE_ENV_PROXY: '1' } };
    const handed = restartWithEnvProxy({
      plan, spawn, proc, execPath: '/usr/bin/node', execArgv: ['--no-deprecation'], argv: ['/usr/bin/node', '/cli/bin/dashclaw.js', 'up', '--yes'],
    });
    assert.equal(handed, true);
    assert.equal(calls[0].command, '/usr/bin/node');
    assert.deepEqual(calls[0].args, ['--no-deprecation', '/cli/bin/dashclaw.js', 'up', '--yes']);
    assert.equal(calls[0].options.stdio, 'inherit');
    assert.equal(calls[0].options.env, plan.env);
    child.emit('exit', 3, null);
    assert.deepEqual(proc.exits, [3]);
  });

  test('a child killed by a signal is a failure', () => {
    const { spawn, child } = fakeSpawn();
    const proc = fakeProcess();
    restartWithEnvProxy({ plan: { action: 'restart', env: {} }, spawn, proc });
    child.emit('exit', null, 'SIGKILL');
    assert.deepEqual(proc.exits, [1]);
  });

  test('passes stop signals on, except Ctrl+C in a terminal, which the child already received', () => {
    const piped = fakeSpawn();
    const pipedProc = fakeProcess({ isTTY: false });
    restartWithEnvProxy({ plan: { action: 'restart', env: {} }, spawn: piped.spawn, proc: pipedProc });
    pipedProc.emit('SIGINT');
    pipedProc.emit('SIGTERM');
    assert.deepEqual(piped.child.kills, ['SIGINT', 'SIGTERM']);

    const term = fakeSpawn();
    const termProc = fakeProcess({ isTTY: true });
    restartWithEnvProxy({ plan: { action: 'restart', env: {} }, spawn: term.spawn, proc: termProc });
    termProc.emit('SIGINT');
    termProc.emit('SIGTERM');
    assert.deepEqual(term.child.kills, ['SIGTERM']);
  });

  test('a restart that cannot start says why and fails', () => {
    const { spawn, child } = fakeSpawn();
    const proc = fakeProcess();
    const errors = [];
    const original = console.error;
    console.error = (message) => errors.push(message);
    try {
      restartWithEnvProxy({ plan: { action: 'restart', env: {} }, spawn, proc });
      child.emit('error', new Error('spawn ENOENT'));
    } finally {
      console.error = original;
    }
    assert.match(errors.join(' '), /spawn ENOENT/);
    assert.deepEqual(proc.exits, [1]);
  });
});
