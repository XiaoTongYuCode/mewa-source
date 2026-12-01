import test from 'node:test';
import assert from 'node:assert/strict';
import { prepareGeneratedFile } from './generated-files.js';
import { executeWorkspaceTool, type WorkspaceToolContext } from './agent-workspace-tools.js';
import { fileDeliveryText } from './agent-deliverables.js';
import type { AgentWorkspaceFile } from '../src/agent-details-types.js';

test('background text and generated file writes cannot repurpose another work item or legacy files', async () => {
  const writer = { scope: 'work:target' };
  const args = { name: 'quarterly.md', content: 'actual data', revision: 0 };
  const legacy = prepareGeneratedFile({ ...args, format: 'text' }, []).file;
  for (const file of [legacy, { ...legacy, writerScope: 'work:other' }]) {
    const files: AgentWorkspaceFile[] = [file], context = { state: () => ({ files }), now: Date.now, writer } as WorkspaceToolContext;
    await assert.rejects(executeWorkspaceTool('write_file', { ...args, content: 'placeholder', revision: 1 }, context), { code: 'FILE_OUTSIDE_WORK' });
    assert.throws(() => prepareGeneratedFile({ ...args, revision: 1, format: 'text' }, files, undefined, writer), { code: 'FILE_OUTSIDE_WORK' });
    assert.equal(files[0].content, 'actual data');
  }
  const first = prepareGeneratedFile({ ...args, format: 'text' }, [], undefined, writer).file;
  assert.equal(prepareGeneratedFile({ ...args, format: 'text', revision: 1 }, [first], undefined, writer).file.revision, 2);
  assert.throws(() => prepareGeneratedFile({ ...args, name: 'new.md', format: 'text' }, Array(30).fill(first), undefined, writer), { code: 'WORKSPACE_FILE_COUNT_LIMIT' });
});

test('assistant cannot turn a guessed URL into a delivery or remove an ordinary public citation', () => {
  const bogus = '现在可以交给你了：[方案.md](https://files.mewa.chat/f/invented/方案.md)';
  assert.doesNotMatch(fileDeliveryText(bogus, false), /https:|交给你/);
  assert.match(fileDeliveryText(bogus, true), /文件卡片/);
  const citation = '来源：[research.pdf](https://example.org/research.pdf)';
  assert.equal(fileDeliveryText(citation, false), citation);
});
