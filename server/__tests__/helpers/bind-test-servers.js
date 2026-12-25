import net from 'node:net';

// Loaded before every test file (setupFiles in vitest.config.js).
//
// A server started without a host, as supertest starts one for `request(app)` with `listen(0)`,
// binds the wildcard address. The port it is given can already belong to another process on
// 127.0.0.1 (an agent's dev server, an MCP helper), and a request to 127.0.0.1 then reaches that
// process: the test sees a status its route never sends, in a different test on every run.
//
// Bound to 127.0.0.1 the server gets a port nothing else holds there, or fails with EADDRINUSE.
// The address is set where Node sets up every listening handle, `_listen2`, because that runs
// before `listen` returns: supertest reads the port straight after `listen(0)`, and
// `listen(0, '127.0.0.1')` resolves the host first and binds too late for that.
const MARK = Symbol.for('codedeck.test.loopbackListen');
const setUp = net.Server.prototype._listen2;
if (typeof setUp !== 'function')
  throw new Error('Cannot bind test servers to 127.0.0.1: net.Server.prototype._listen2 is not a function in Node ' + process.version);

if (!setUp[MARK]) {
  // A named host arrives as its address, a socket path with port -1, a handle or descriptor with
  // no port to choose: only a TCP port without a host is given the loopback address.
  const loopbackListen = function (address, port, addressType, backlog, fd, flags) {
    const withoutHost = address === null && (fd === undefined || fd === null) && Number.isInteger(port) && port >= 0;
    return withoutHost
      ? setUp.call(this, '127.0.0.1', port, 4, backlog, fd, flags)
      : setUp.call(this, address, port, addressType, backlog, fd, flags);
  };
  loopbackListen[MARK] = true;
  net.Server.prototype._listen2 = loopbackListen;
}
