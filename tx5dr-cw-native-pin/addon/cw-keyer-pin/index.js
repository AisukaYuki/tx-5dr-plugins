'use strict';

/**
 * Loader for the cw_keyer_pin native addon.
 *
 * Returns the binding object on success, or an empty object when the addon
 * could not be loaded (non-Linux platform, missing toolchain at install time,
 * or ABI mismatch). Callers must handle the missing `setPin` case by falling
 * back to serialport's set() implementation.
 */

let binding = null;

// Native addon is only meaningful on Linux (uses TIOCMBIS/TIOCMBIC ioctls).
// On other platforms, return empty object so callers fall back to serialport.
if (process.platform === 'linux') {
  // Lookup order:
  //   1. ./build/Release or ./build/Debug — produced by `node-gyp rebuild`
  //      (this is what TX-5DR's own install does).
  //   2. ./prebuilt/<platform>-<arch>/ — shipped with this repository copy so
  //      the addon works without a compiler (only the Linux x64 build is
  //      bundled; other architectures need to build from source).
  const candidates = [
    './build/Release/cw_keyer_pin.node',
    './build/Debug/cw_keyer_pin.node',
    `./prebuilt/${process.platform}-${process.arch}/cw_keyer_pin.node`,
  ];
  for (const candidate of candidates) {
    try {
      binding = require(candidate);
      break;
    } catch (loadErr) {
      binding = null;
    }
  }
}

if (binding && typeof binding.setPin !== 'function') {
  binding = null;
}

module.exports = binding || {};
