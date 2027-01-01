'use strict';

const http = require('node:http');
const bills = new Map();

function createBill(input) {
  const { station, month, currency, hours, rateMinor } = input ?? {};
  if (typeof station !== 'string' || !station.trim() || typeof month !== 'string'
      || !/^\d{4}-(0[1-9]|1[0-2])$/.test(month) || typeof currency !== 'string' || !/^[A-Z]{3}$/.test(currency)
      || !Number.isSafeInteger(hours) || hours <= 0 || !Number.isSafeInteger(rateMinor) || rateMinor <= 0) {
    return [400, { error: 'invalid_bill' }];
  }
  const amountMinor = hours * rateMinor;
  if (!Number.isSafeInteger(amountMinor)) return [400, { error: 'invalid_amount' }];
  const key = JSON.stringify([station, month, currency]);
  const existing = bills.get(key);
  if (existing) {
    return existing.hours === hours && existing.rateMinor === rateMinor
      ? [200, existing] : [409, { error: 'bill_conflict' }];
  }
  const bill = { station, month, currency, hours, rateMinor, amountMinor };
  bills.set(key, bill);
  return [201, bill];
}

const server = http.createServer(async (req, res) => {
  function send(status, body) {
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(body));
  }
  if (req.method === 'GET' && req.url === '/health') return send(200, { ready: true });
  if (req.method !== 'POST' || req.url !== '/bills') return send(404, { error: 'not_found' });
  try {
    let text = '';
    for await (const chunk of req.setEncoding('utf8')) {
      text += chunk;
      if (text.length > 4096) return send(413, { error: 'too_large' });
    }
    send(...createBill(JSON.parse(text)));
  } catch {
    send(400, { error: 'invalid_json' });
  }
});

server.listen(0, '127.0.0.1', () => {
  if (require.main === module) console.log('http://127.0.0.1:' + server.address().port);
});
module.exports = server;
