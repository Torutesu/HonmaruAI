const { affectsIos, nativeProject } = require('./ios-impact.cjs');

// The browser runs the built web client against the Worker. Both import
// shared packages, so any unknown or shared input still runs both suites.
function impact(paths) {
  // docs also contains runtime inputs, including the Worker admin API schema.
  const relevant = paths.filter(path =>
    !nativeProject.test(path) && !path.startsWith('lp/') &&
    !(path.startsWith('docs/') && path.endsWith('.md'))
  );
  return {
    worker: paths.length === 0 || relevant.some(path => !path.startsWith('web-react/')),
    browser: paths.length === 0 || relevant.length > 0,
  };
}

if (require.main === module) {
  const paths = require('node:fs').readFileSync(0, 'utf8').split('\0').filter(Boolean);
  console.log(`required=${paths.length === 0 || affectsIos(paths)}`);
  const { worker, browser } = impact(paths);
  console.log(`worker=${worker}`);
  console.log(`browser=${browser}`);
}

module.exports = { impact };
