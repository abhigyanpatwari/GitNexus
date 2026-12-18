import {
  describe,
  it,
  expect,
  beforeAll,
  CROSS_FILE_FIXTURES,
  getRelationships,
  getNodesByLabel,
  getNodesByLabelFull,
  runPipelineFromRepo,
  type PipelineResult,
} from '../../../support/fixtures.js';
import path from 'path';

describe('Phase 9 — Cross-File Call-Result Binding: Ruby', () => {
  let result: PipelineResult;

  beforeAll(async () => {
    result = await runPipelineFromRepo(path.join(CROSS_FILE_FIXTURES, 'rb-cross-file'), () => {});
  }, 60000);

  it('detects User class with save and get_name methods', () => {
    const userFile = 'models/user.rb';
    const classes = getNodesByLabelFull(result, 'Class')
      .filter(({ properties }) => properties.filePath === userFile)
      .map(({ name }) => name);
    expect(classes).toContain('User');
    const methods = getRelationships(result, 'HAS_METHOD')
      .filter(
        (edge) =>
          edge.source === 'User' &&
          edge.sourceFilePath === userFile &&
          edge.targetFilePath === userFile,
      )
      .map(({ target }) => target);
    expect(methods).toContain('save');
    expect(methods).toContain('get_name');
  });

  it('detects get_user factory method', () => {
    expect(getNodesByLabel(result, 'Method')).toContain('get_user');
  });

  it('resolves user.save in process() to User#save via cross-file return type', () => {
    const saveCalls = getRelationships(result, 'CALLS')
      .filter((edge) => edge.source === 'process' && edge.target === 'save')
      .map(({ sourceFilePath, targetFilePath }) => [sourceFilePath, targetFilePath]);
    expect(saveCalls).toEqual([['app.rb', 'models/user.rb']]);
  });
});

describe('Consumer-Before-Provider: Ruby', () => {
  let result: PipelineResult;

  beforeAll(async () => {
    result = await runPipelineFromRepo(
      path.join(CROSS_FILE_FIXTURES, 'rb-consumer-before-provider'),
      () => {},
    );
  }, 60000);

  it('detects User class and save method', () => {
    expect(getNodesByLabel(result, 'Class')).toContain('User');
    expect(getNodesByLabel(result, 'Method')).toContain('save');
  });

  it('resolves user.save in process() to User#save', () => {
    const calls = getRelationships(result, 'CALLS');
    const saveCall = calls.find((c) => c.target === 'save' && c.source === 'process');
    expect(saveCall).toBeDefined();
  });
});
