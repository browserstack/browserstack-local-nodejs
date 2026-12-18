var expect = require('expect.js'),
    fs = require('fs'),
    os = require('os'),
    path = require('path'),
    browserstack = require('../index');

// Regression tests for #119.
//
// When the caller passes `binarypath`, the binary is theirs: start() and
// startSync() must not unlink it and retry a download when it fails to run.
// The retry loop could never use a fresh download anyway, because each retry
// re-applies `binarypath` from the options.
//
// Stubs are shell scripts, so these are skipped on Windows.
describe('Local with a user-supplied binarypath', function () {
  var stubDir, bsLocal;

  function stub(name, body) {
    var stubPath = path.join(stubDir, name);
    fs.writeFileSync(stubPath, '#!/bin/sh\n' + body + '\n', { mode: 0o755 });
    return stubPath;
  }

  function failingStub() {
    return stub('failing-binary.sh', 'echo \'{"state":"disconnected","message":{"message":"Invalid key"}}\'; exit 1');
  }

  function options(binaryPath) {
    return {
      key: 'dummy-key',
      binarypath: binaryPath,
      logFile: path.join(stubDir, 'local.log')
    };
  }

  before(function () {
    stubDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bs-local-binarypath-'));
  });

  beforeEach(function () {
    bsLocal = new browserstack.Local();
  });

  if (os.platform().match(/win32/i)) {
    it.skip('skipped on Windows (stub binaries are shell scripts)');
    return;
  }

  it('start() keeps the binary and reports the error once without retrying', function (done) {
    this.timeout(10000);
    var binaryPath = failingStub();
    var calls = [];

    bsLocal.start(options(binaryPath), function (error) {
      calls.push(error);
    });

    setTimeout(function () {
      expect(fs.existsSync(binaryPath)).to.be(true);
      expect(calls.length).to.equal(1);
      expect(calls[0]).to.be.an('object');
      expect(calls[0].message).to.match(/Command failed/);
      expect(bsLocal.retriesLeft).to.equal(9);
      done();
    }, 1000);
  });

  it('startSync() keeps the binary and does not retry', function () {
    // spawnSync only reports an error (and so only hit the retry path) when the
    // binary cannot be launched at all, e.g. when it is not executable.
    var binaryPath = path.join(stubDir, 'not-executable');
    fs.writeFileSync(binaryPath, 'not a binary', { mode: 0o644 });

    expect(function () {
      bsLocal.startSync(options(binaryPath));
    }).to.throwError();

    expect(fs.existsSync(binaryPath)).to.be(true);
    expect(bsLocal.retriesLeft).to.equal(9);
  });
});
