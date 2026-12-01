var childProcess = require('child_process'),
  os = require('os'),
  fs = require('fs'),
  util = require('util'),
  path = require('path'),
  running = require('is-running'),
  LocalBinary = require('./LocalBinary'),
  LocalError = require('./LocalError'),
  version = require('../package.json').version,
  treeKill = require('tree-kill');

function Local(){
  this.sanitizePath = function(rawPath) {
    var doubleQuoteIfRequired = this.windows && !rawPath.match(/"[^"]+"/) ? '"' : '';
    return doubleQuoteIfRequired + rawPath + doubleQuoteIfRequired;
  };

  this.windows = os.platform().match(/mswin|msys|mingw|cygwin|bccwin|wince|emc|win32/i);
  this.pid = undefined;
  this.isProcessRunning = false;
  this.retriesLeft = 9;
  this.key = process.env.BROWSERSTACK_ACCESS_KEY;
  this.logfile = this.sanitizePath(path.join(process.cwd(), 'local.log'));
  this.opcode = 'start';
  this.exitCallback;
  /*
   * Binary-download fallback signalling, scoped to THIS Local instance. Replaces
   * the former process.env.BINARY_DOWNLOAD_* globals, which bled retry/fallback
   * state (and the cached source URL) across every concurrent Local instance in
   * the process and let a pre-set env var steer the download to an arbitrary
   * host. This single object is shared with each LocalBinary the retry loop
   * creates, so the fallback URL is still cached across retries of THIS instance
   * only.
   */
  this.binaryDownloadState = { fallbackEnabled: false, errorMessage: null, sourceURL: null };

  this.errorRegex = /\*\*\* Error: [^\r\n]*/i;
  this.doneRegex = /Press Ctrl-C to exit/i;

  this.startSync = function(options) {
    this.userArgs = [];
    var that = this;
    this.addArgs(options);

    if(typeof options['onlyCommand'] !== 'undefined')
      return;

    const binaryPath = this.getBinaryPath(null, options['bs-host']);
    that.binaryPath = binaryPath;
    try {
      fs.writeFileSync(that.logfile, '');
    } catch(e) {
      console.error('Could not clear log file: ', e.message);
    }
    that.opcode = 'start';
    if(!this.binaryPath){
      return new LocalError('Couldn\'t find binary file');
    }
    try{
      const obj = childProcess.spawnSync(that.binaryPath, that.getBinaryArgs());
      /* stdout is null on a spawn failure; reading .length masked the real cause
         and the binary was deleted on a TypeError rather than the actual error. */
      if(obj.error) {
        throw obj.error;
      }
      this.tunnel = {pid: obj.pid};
      var data = {};
      if(obj.stdout.length > 0)
        data = JSON.parse(obj.stdout);
      else if(obj.stderr.length > 0)
        data = JSON.parse(obj.stderr);
      else
        return new LocalError('No output received');
      if(data['state'] != 'connected'){
        return new LocalError(that.getErrorMessage(data));
      } else {
        that.pid = data['pid'];
        that.isProcessRunning = true;
        return;
      }
    }catch(error){
      const binaryDownloadErrorMessage = `Error while trying to execute binary: ${util.format(error)}`;
      console.error(binaryDownloadErrorMessage);
      if(that.retriesLeft > 0) {
        console.log('Retrying Binary Download. Retries Left', that.retriesLeft);
        that.retriesLeft -= 1;
        if(that.binary) that.binary.waitWhileBinaryBusySync(that.binaryPath);
        try { fs.unlinkSync(that.binaryPath); } catch(err) { /* ignored */ }
        /* Still there: binaryPath() would hand back the same unusable file. */
        if(fs.existsSync(that.binaryPath)) {
          return new LocalError(binaryDownloadErrorMessage);
        }
        delete(that.binaryPath);
        that.binaryDownloadState.errorMessage = binaryDownloadErrorMessage;
        that.binaryDownloadState.fallbackEnabled = true;
        return that.startSync(options);
      } else {
        throw new LocalError(error.toString());
      }
    }
  };

  this.start = function(options, callback){
    this.userArgs = [];
    var that = this;
    this.addArgs(options);

    if(typeof options['onlyCommand'] !== 'undefined')
      return callback();

    this.getBinaryPath(function(binaryPath){
      /* Matches startSync's check below: the download can exhaust its retries
         and hand back nothing, and execFile(undefined) throws uncatchably. */
      if(!binaryPath) {
        return callback(new LocalError('Couldn\'t find binary file'));
      }
      that.binaryPath = binaryPath;
      try {
        fs.writeFileSync(that.logfile, '');
      } catch(e) {
        console.error('Could not clear log file: ', e.message);
      }

      that.opcode = 'start';
      that.tunnel = childProcess.execFile(that.binaryPath, that.getBinaryArgs(), function(error, stdout, stderr){
        if(error) {
          const binaryDownloadErrorMessage = `Error while trying to execute binary: ${util.format(error)}`;
          console.error(binaryDownloadErrorMessage);
          if(that.retriesLeft > 0) {
            console.log('Retrying Binary Download. Retries Left', that.retriesLeft);
            that.retriesLeft -= 1;
            var replace = function(waitsLeft) {
              if(waitsLeft > 0 && fs.existsSync(that.binaryPath) &&
                 that.binary && that.binary.isBinaryBusy(that.binaryPath)) {
                return setTimeout(function() { replace(waitsLeft - 1); }, 1000);
              }
              try { fs.unlinkSync(that.binaryPath); } catch(err) { /* ignored */ }
              if(fs.existsSync(that.binaryPath)) {
                return callback(new LocalError(binaryDownloadErrorMessage));
              }
              delete(that.binaryPath);
              that.binaryDownloadState.errorMessage = binaryDownloadErrorMessage;
              that.binaryDownloadState.fallbackEnabled = true;
              that.start(options, callback);
            };
            replace(3);
            return;
          } else {
            callback(new LocalError(error.toString()));
            return;
          }
        }

        var data = {};
        var output = stdout || stderr;
        if(!output) {
          callback(new LocalError('No output received'));
          return;
        }
        try {
          data = JSON.parse(output);
        } catch(parseError) {
          callback(new LocalError('Invalid output received: ' + parseError.message, output));
          return;
        }

        if(data['state'] != 'connected'){
          callback(new LocalError(that.getErrorMessage(data)));
        } else {
          that.pid = data['pid'];
          that.isProcessRunning = true;
          callback();
        }
      });
    }, options['bs-host']);
  };

  // The binary reports failures as {"state": "...", "message": {"message": "..."}},
  // but not every non-connected payload carries a message key. Dereferencing it
  // blindly throws, and inside the execFile callback that throw is an
  // uncaughtException the caller cannot catch. See LOC-7325.
  this.getErrorMessage = function(data){
    var message = data && data['message'];
    if(message && typeof message === 'object')
      message = message['message'];
    return message || 'Failed to start BrowserStack Local';
  };

  this.isRunning = function(){
    return this.pid && running(this.pid) && this.isProcessRunning;
  };

  this.stop = function (callback) {
    if(!this.pid) return callback();
    var that = this;
    this.killAllProcesses(function(error){
      // A kill error for a process that has already exited (a repeat stop(), or
      // taskkill on Windows reporting the pid as not found) still means the
      // tunnel is stopped, so it is reported as success.
      if(error && running(that.pid)) return callback(new LocalError(error.toString()));
      that.pid = undefined;
      that.isProcessRunning = false;
      callback();
    });
  };

  this.addArgs = function(options){
    for(var key in options){
      var value = options[key];

      switch(key){
      case 'key':
        if(value)
          this.key = value;
        break;

      case 'verbose':
        if(value.toString() !== 'true')
          this.verboseFlag = value;
        else {
          this.verboseFlag = '1';
        }
        break;

      case 'force':
        if(value)
          this.forceFlag = '--force';
        break;

      case 'only':
        if(value)
          this.onlyHosts = value;
        break;

      case 'onlyAutomate':
        if(value)
          this.onlyAutomateFlag = '--only-automate';
        break;

      case 'forcelocal':
      case 'forceLocal':
        if(value)
          this.forceLocalFlag = '--force-local';
        break;

      case 'localIdentifier':
        if(value)
          this.localIdentifierFlag = value;
        break;

      case 'f':
      case 'folder':
        if(value){
          this.folderFlag = '-f';
          this.folderPath = this.sanitizePath(value);
        }
        break;

      case 'useCaCertificate':
        if(value)
          this.useCaCertificate = value;
        break;

      case 'proxyHost':
        if(value)
          this.proxyHost = value;
        break;

      case 'proxyPort':
        if(value)
          this.proxyPort = value;
        break;

      case 'proxyUser':
        if(value)
          this.proxyUser = value;
        break;

      case 'proxyPass':
        if(value)
          this.proxyPass = value;
        break;

      case 'forceproxy':
      case 'forceProxy':
        if(value)
          this.forceProxyFlag = '--force-proxy';
        break;

      case 'logfile':
      case 'logFile':
        if(value)
          this.logfile = this.sanitizePath(value);
        break;

      case 'parallelRuns':
        if(value)
          this.parallelRunsFlag = value;
        break;

      case 'binarypath':
        if(value)
          this.binaryPath = value;
        break;

      default:
        if(value.toString().toLowerCase() == 'true'){
          this.userArgs.push('--' + key);
        } else {
          this.userArgs.push('--' + key);
          this.userArgs.push(value);
        }
        break;
      }
    }
  };

  this.getBinaryPath = function(callback, bsHost){
    if(typeof(this.binaryPath) == 'undefined'){
      this.binary = new LocalBinary();
      /* Share THIS instance's download-fallback state so it survives across the
       * LocalBinary objects recreated during the retry loop, without ever
       * touching process-global state. */
      this.binary.downloadState = this.binaryDownloadState;
      var conf = {};
      if(this.proxyHost && this.proxyPort){
        conf.proxyHost = this.proxyHost;
        conf.proxyPort = this.proxyPort;
        /* The running binary already gets these as --proxy-user/--proxy-pass
           (getBinaryArgs); the download goes through the same proxy and needs them too. */
        if(this.proxyUser) {
          conf.proxyUser = this.proxyUser;
          conf.proxyPass = this.proxyPass;
        }
      }
      if (this.useCaCertificate) {
        conf.useCaCertificate = this.useCaCertificate;
      }
      if(!callback) {
        return this.binary.binaryPath(conf, bsHost, this.key, this.retriesLeft);
      }
      this.binary.binaryPath(conf, bsHost, this.key, this.retriesLeft, callback);
    } else {
      console.log('BINARY PATH IS DEFINED');
      if(!callback) {
        return this.binaryPath;
      }
      callback(this.binaryPath);
    }
  };

  this.getBinaryArgs = function(){
    var args = ['--daemon', this.opcode, '--log-file', this.logfile, '--source', `nodejs-${version}`];
    if(this.key) {
      args.push('--key');
      args.push(this.key);
    }
    if(this.folderFlag)
      args.push(this.folderFlag);
    if(this.folderPath)
      args.push(this.folderPath);
    if(this.forceLocalFlag)
      args.push(this.forceLocalFlag);
    if(this.localIdentifierFlag){
      args.push('--local-identifier');
      args.push(this.localIdentifierFlag);
    }
    if(this.parallelRunsFlag){
      args.push('--parallel-runs');
      args.push(this.parallelRunsFlag.toString());
    }
    if(this.onlyHosts) {
      args.push('--only');
      args.push(this.onlyHosts);
    }
    if(this.onlyAutomateFlag)
      args.push(this.onlyAutomateFlag);
    if (this.useCaCertificate) {
      args.push('--use-ca-certificate');
      args.push(this.useCaCertificate);
    }
    if(this.proxyHost){
      args.push('--proxy-host');
      args.push(this.proxyHost);
    }
    if(this.proxyPort){
      args.push('--proxy-port');
      args.push(this.proxyPort);
    }
    if(this.proxyUser){
      args.push('--proxy-user');
      args.push(this.proxyUser);
    }
    if(this.proxyPass){
      args.push('--proxy-pass');
      args.push(this.proxyPass);
    }
    if(this.forceProxyFlag)
      args.push(this.forceProxyFlag);
    if(this.forceFlag)
      args.push(this.forceFlag);
    if(this.verboseFlag){
      args.push('--verbose');
      args.push(this.verboseFlag.toString());
    }
    for(var i in this.userArgs){
      args.push(this.userArgs[i]);
    }
    return args;
  };

  this.killAllProcesses = function(callback){
    treeKill(this.pid, 'SIGTERM', callback);
  };
}

module.exports = Local;
