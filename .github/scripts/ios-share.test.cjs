const {test} = require('node:test');
const assert = require('node:assert/strict');
const {readFileSync} = require('node:fs');
const read = path => readFileSync(path, 'utf8');

test('the shipped iPhone app embeds a Share extension with a separate signing profile', () => {
  const project = read('TikTokForWork.xcodeproj/project.pbxproj');
  assert.ok(project.includes('HonmaruShare.appex in Embed'));
  for (const path of ['project.yml', 'TikTokForWork.xcodeproj/project.pbxproj', 'scripts/ExportOptions.plist.template']) {
    assert.ok(read(path).includes('com.honmaru.ai.share'), path);
    assert.ok(read(path).includes('HonmaruShare AppStore'), path);
  }
  assert.ok(read('.github/workflows/testflight.yml').includes('IOS_SHARE_PROVISIONING_PROFILE'));
});

test('Photos, Files and Safari activation, with only the dedicated keychain group shared', () => {
  const info = read('HonmaruShare/Info.plist');
  assert.ok(info.includes('com.apple.share-services'));
  for (const type of ['Image', 'File', 'WebURL']) assert.ok(info.includes('NSExtensionActivationSupports' + type + 'WithMaxCount'));
  const groups = path => [...read(path).matchAll(/<string>\$\(AppIdentifierPrefix\)([^<]+)<\/string>/g)].map(m => m[1]);
  assert.deepEqual(groups('TikTokForWork/HonmaruAI.entitlements'), ['com.honmaru.ai', 'com.honmaru.ai.sharing']);
  assert.deepEqual(groups('HonmaruShare/Share.entitlements'), ['com.honmaru.ai.sharing']);
});
