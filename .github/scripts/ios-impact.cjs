const fs = require('node:fs');

// Keep the native-only skip list and simulator selection in sync.
const nativeProject = /^(?:TikTokForWork|TikTokForWorkTests|TikTokForWorkUITests|TikTokForWork\.xcodeproj|HonmaruShare)\//;
const IOS_AFFECTING_PATHS = [
  nativeProject,
  /^Config\//,
  // Inputs read by the share extension and release checks in the iOS job.
  /^web-react\/public\/privacy\.html$/,
  /^scripts\/(?:test-ios-share\.swift|verify-review-config\.mjs|ExportOptions\.plist\.template)$/,
  /^\.github\/scripts\/(?:ios-share\.test|ios-impact|pr-impact)\.cjs$/,
  /^\.github\/workflows\/testflight\.yml$/,
  /^apps\/mobile\//,
  /^packages\/(?:core|protocol)\//,
  /\.xcodeproj\//,
  /^VERSION$/,
  /^package(?:-lock)?\.json$/,
  /^scripts\/(?:check-versions|verify)\./,
  /^(?:project|Project)\.(?:yml|swift)$/,
];

function affectsIos(paths) {
  return paths.some((path) => IOS_AFFECTING_PATHS.some((pattern) => pattern.test(path)));
}

if (require.main === module) {
  const paths = fs.readFileSync(0, 'utf8').split(/\r?\n/).filter(Boolean);
  process.stdout.write(`required=${affectsIos(paths)}\n`);
}

module.exports = {affectsIos, nativeProject};
