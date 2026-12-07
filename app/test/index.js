'use strict';

const { readdirSync } = require('node:fs');
const path = require('node:path');

// Node 22 can execute this directory as an explicit test entry point.
if (path.resolve(process.argv[1]) === __dirname) {
  for (const name of readdirSync(__dirname).filter(name => /\.test\.(?:js|mjs|cjs)$/.test(name)).sort()) {
    require('./' + name);
  }
}
