const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

test('TabStax #1071 unchanged consumer replay passes all five checks', () => {
  const input = fs.readFileSync(path.join(__dirname, '../fixtures/duo-citation-repair-1071.test.cjs'));
  const output = execFileSync(process.execPath, [], {
    cwd: path.join(__dirname, '../../scripts'),
    input,
    encoding: 'utf8',
  });
  expect(JSON.parse(output)).toEqual({ executed: 5, failed: 0, skipped: 0 });
});
