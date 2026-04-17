// Entry point for bundling Readability.js for browser use
const { Readability } = require('@mozilla/readability');
const { isProbablyReaderable } = require('@mozilla/readability');

// Expose as browser globals for use in Chrome extension content scripts
window.Readability = Readability;
window.isProbablyReaderable = isProbablyReaderable;
