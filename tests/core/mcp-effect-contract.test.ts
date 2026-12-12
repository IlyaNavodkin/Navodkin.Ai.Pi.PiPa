import assert from 'node:assert/strict';
import test from 'node:test';
import { isMcpRequest } from '../../packages/contracts/mcp';

const tool = { type: 'mcp.trust', discoveryId: '37c54133-b795-4c3a-a633-4c87efa838b8', toolName: 'set_value' };

test('MCP trust permits an explicit write effect and retains the legacy read request', () => {
  assert.ok(isMcpRequest(tool));
  assert.ok(isMcpRequest({ ...tool, effect: 'read' }));
  assert.ok(isMcpRequest({ ...tool, effect: 'write' }));
  assert.equal(isMcpRequest({ ...tool, effect: 'all' }), false);
  assert.equal(isMcpRequest({ ...tool, effect: null }), false);
  assert.equal(isMcpRequest({ ...tool, effect: true }), false);
});
