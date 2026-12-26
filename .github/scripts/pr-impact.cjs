// The browser runs the built web client against the Worker. Both import
// shared packages, so any unknown or shared input still runs both suites.
function impact(paths) {
  const independent = /^(?:docs|lp|TikTokForWork|TikTokForWorkTests|TikTokForWorkUITests|TikTokForWork\.xcodeproj|HonmaruShare)\//;
  const relevant = paths.filter(path => !independent.test(path));
  return {
    worker: paths.length === 0 || relevant.some(path => !path.startsWith('web-react/')),
    browser: paths.length === 0 || relevant.length > 0,
  };
}

if (require.main === module) {
  const paths = require('node:fs').readFileSync(0, 'utf8').split('\0').filter(Boolean);
  const { affectsIos } = require('./ios-impact.cjs');
  console.log(`required=${affectsIos(paths)}`);
  const { worker, browser } = impact(paths);
  console.log(`worker=${worker}`);
  console.log(`browser=${browser}`);
}

module.exports = { impact };
