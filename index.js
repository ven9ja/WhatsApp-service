const express = require('express');
const { default: makeWASocket, fetchLatestBaileysVersion, DisconnectReason, initAuthCreds, BufferJSON } = require('@whiskeysockets/baileys');
const qrcode = require('qrcode');
const pino = require('pino');
const { createClient } = require('@supabase/supabase-js');

console.log('VERSION 9 - CORS + VEND9JA BACKEND ✅');
console.log('SUPABASE_URL exists:', !!process.env.SUPABASE_URL);
console.log('SUPABASE_KEY exists:', !!process.env.SUPABASE_KEY);

const app = express();
app.use(express.json());

// CORS - allow Vend9ja frontend (Netlify) to call this service
app.use((req, res, next) => {
  res.header('Access-Control-Allow-Origin', '*');
  res.header('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  res.header('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  if (req.method === 'OPTIONS') return res.sendStatus(200);
  next();
});

const PORT = process.env.PORT || 3000;
let sock, qrCode = null, isReady = false, isStarting = false, restartTimer = null;

const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY);

async function useSupabaseAuthState() {
  const { data: credsDoc, error: credsErr } = await supabase.from('auth').select('data').eq('id', 'creds').single();
  let creds;
  if (credsDoc && credsDoc.data) {
    try {
      creds = JSON.parse(credsDoc.data, BufferJSON.reviver);
      console.log('Loaded creds from Supabase ✅');
    } catch(e) {
      console.log('Creds parse fail, creating new', e.message);
      creds = initAuthCreds();
    }
  } else {
    console.log('No creds found, creating new -', credsErr?.message || 'new user');
    creds = initAuthCreds();
  }
  const saveCreds = async () => {
    try {
      const { error } = await supabase.from('auth').upsert({ id: 'creds', data: JSON.stringify(creds, BufferJSON.replacer) });
      if (error) console.log('Save creds FAIL ❌', error.message);
      else console.log('Save creds OK ✅');
    } catch(e) { console.log('Save creds error', e.message); }
  };
  const keys = {
    get: async (type, ids) => {
      const data = {};
      await Promise.all(ids.map(async (id) => {
        try {
          const { data: doc } = await supabase.from('auth').select('data').eq('id', `${type}-${id}`).single();
          if (doc && doc.data) data[id] = JSON.parse(doc.data, BufferJSON.reviver);
        } catch(e) {}
      }));
      return data;
    },
    set: async (data) => {
      const ops = [];
      for (const type in data) {
        for (const id in data[type]) {
          const value = data[type][id];
          if (value) {
            ops.push(supabase.from('auth').upsert({ id: `${type}-${id}`, data: JSON.stringify(value, BufferJSON.replacer) }));
          } else {
            ops.push(supabase.from('auth').delete().eq('id', `${type}-${id}`));
          }
        }
      }
      const results = await Promise.all(ops);
      results.forEach(r => { if (r.error) console.log('Keys set FAIL ❌', r.error.message); });
    }
  };
  return { state: { creds, keys }, saveCreds };
}

async function getJids(phone) {
  const clean = String(phone).replace('+', '').replace(/\s/g, '');
  const list = [];
  if (sock) {
    try {
      const results = await sock.onWhatsApp(clean);
      console.log('onWhatsApp result for', clean, JSON.stringify(results));
      const r = results && results[0];
      if (r) {
        if (r.lid) list.push(r.lid);
        if (r.jid) list.push(r.jid);
      }
    } catch(e) { console.log('onWhatsApp fail', e.message); }
  }
  const pn = clean + '@s.whatsapp.net';
  if (!list.includes(pn)) list.push(pn);
  return list;
}
async function getJid(phone) {
  const list = await getJids(phone);
  return list[0];
}
async function sendWithFallback(phone, text) {
  const jidsToTry = await getJids(phone);
  let lastErr = null;
  for (const jid of jidsToTry) {
    try {
      console.log('Trying send to JID:', jid);
      const sent = await sock.sendMessage(jid, { text });
      console.log('Sent OK to', jid, 'ID:', sent.key.id);
      return sent;
    } catch(e) {
      console.log('Send fail to', jid, '|', e.message);
      lastErr = e;
    }
  }
  throw lastErr || new Error('bad-request');
}
function scheduleRestart(delay) {
  if (restartTimer) clearTimeout(restartTimer);
  isStarting = false;
  restartTimer = setTimeout(start, delay);
}
async function start() {
  if (isStarting) return;
  isStarting = true;
  try {
    const { state, saveCreds } = await useSupabaseAuthState();
    const { version } = await fetchLatestBaileysVersion();
    sock = makeWASocket({ 
      version, 
      auth: state, 
      logger: pino({level:'silent'}),
      printQRInTerminal: false,
      browser: ['Ubuntu', 'Chrome', '121.0.0.0'],
      syncFullHistory: false,
      markOnlineOnConnect: true,
      keepAliveIntervalMs: 30000,
      getMessage: async () => { return { conversation: '' }; }
    });
    sock.ev.on('creds.update', saveCreds);
    sock.ev.on('messages.upsert', async (m) => {
      try {
        for (const msg of (m.messages || [])) {
          if (!msg.key.fromMe) {
            const from = msg.key.remoteJid;
            const text = msg.message?.conversation || msg.message?.extendedTextMessage?.text || '(no text)';
            console.log('📩 INBOUND from', from, ':', text);
          }
        }
      } catch(e) { console.log('Inbound log fail', e.message); }
    });
    sock.ev.on('connection.update', async (u) => {
      console.log('Connection update:', JSON.stringify(u));
      if (u.qr) qrCode = await qrcode.toDataURL(u.qr);
      if (u.connection === 'open') { 
        isReady = true; qrCode = null; isStarting = false;
        console.log('WhatsApp ready ✅');
        await saveCreds();
      }
      if (u.connection === 'close') {
        isReady = false;
        const statusCode = u.lastDisconnect?.error?.output?.statusCode;
        console.log('Connection closed, status:', statusCode, u.lastDisconnect?.error?.message);
        try { sock?.end(); } catch(e) {}
        try { sock?.ws?.close(); } catch(e) {}
        sock = null;
        if (statusCode === DisconnectReason.loggedOut) {
          console.log('Logged out - clearing auth, need re-pair');
          try { await supabase.from('auth').delete().neq('id', ''); } catch(e){}
          scheduleRestart(10000);
          return;
        }
        console.log('Restarting in 10s - old socket closed ✅');
        scheduleRestart(10000);
      }
    });
  } catch(e) {
    console.log('Start error:', e);
    scheduleRestart(10000);
  }
}
start();

setInterval(() => {
  console.log(`💓 HEARTBEAT alive | WhatsApp: ${isReady ? 'connected' : 'disconnected'} | Time: ${new Date().toLocaleString("en-NG", { timeZone: "Africa/Lagos" })}`);
  fetch(`http://127.0.0.1:${PORT}/`).catch(() => {});
  fetch(`https://whatsapp-service-k1br.onrender.com/`).catch(() => {});
  if (!sock && !isStarting) {
    console.log('💓 Socket dead - restarting...');
    start();
  }
}, 240000);

app.get('/supabase-test', async (req,res)=>{
  try {
    if (!process.env.SUPABASE_URL) return res.send('SUPABASE_URL NOT SET ❌');
    const { error } = await supabase.from('auth').select('id').limit(1);
    if (error) return res.send(`Supabase FAIL ❌ : ${error.message}`);
    res.send('Supabase OK ✅ - Table auth dey');
  } catch(e) {
    res.send(`Supabase FAIL ❌ : ${e.message}`);
  }
});
app.get('/reset', async (req,res)=>{
  try {
    await supabase.from('auth').delete().neq('id', '');
    isReady = false;
    qrCode = null;
    res.send('<h1>Auth cleared ✅</h1><p>Now go to Render and do Manual Deploy > Deploy, then open /pair again</p>');
  } catch(e){ res.send(`<h1>Reset Error: ${e.message}</h1>`); }
});
app.get('/pair', async (req,res)=>{
  const phone = req.query.phone;
  if(!phone) return res.send('<h1>Use: /pair?phone=2348012345678</h1>');
  if(!sock) return res.send('<h1>Not ready, wait 10s</h1>');
  if(isReady) return res.send('<h1>Already connected ✅ - no need pair again</h1>');
  try {
    const code = await sock.requestPairingCode(phone);
    res.send(`<h1>Code: ${code}</h1><p>WhatsApp → Linked Devices → Link with phone number instead</p>`);
  } catch(e){ res.send(`<h1>Error: ${e.message}</h1>`); }
});
app.get('/qr', (req,res)=>{
  if(isReady) return res.send('<h1>Connected ✅</h1>');
  if(!qrCode) return res.send('<h1>QR not ready, wait 10s and refresh</h1>');
  res.send(`<html><body style="text-align:center"><h2>Scan QR</h2><img src="${qrCode}" style="width:300px;height:300px"/></body></html>`);
});

app.post('/send', async (req,res)=>{
  if(!isReady) return res.status(503).json({error:'not ready'});
  const {phone,message} = req.body;
  try {
    const sent = await sendWithFallback(phone, message);
    res.json({success:true, message_id: sent.key.id});
  } catch(e){ res.status(500).json({error: e.message}); }
});

// VEND9JA BACKEND - new order: send to vendor + customer in one call
app.post('/vend9ja/order', async (req,res)=>{
  if(!isReady) return res.status(503).json({error:'not ready'});
  const {vendor_phone, customer_phone, customer_name, order_number, total, items} = req.body;
  try {
    const results = {};
    if (vendor_phone) {
      const s = await sendWithFallback(vendor_phone, `🔔 New order! ${order_number || ''}\nCustomer: ${customer_name || ''}\nTotal: ₦${total || ''}\n${items || ''}\nCheck Vend9ja dashboard.`);
      results.vendor_id = s.key.id;
    }
    if (customer_phone) {
      const s = await sendWithFallback(customer_phone, `Hello ${customer_name || ''}, your order ${order_number || ''} don enter ✅\nTotal: ₦${total || ''}\nVendor dey prepare am. Thank you for shopping with Vend9ja.`);
      results.customer_id = s.key.id;
    }
    res.json({success:true, ...results});
  } catch(e){ res.status(500).json({error: e.message}); }
});

// VEND9JA BACKEND - order status update: vendor dashboard already dey call /send, but this one na for backend use
app.post('/vend9ja/status', async (req,res)=>{
  if(!isReady) return res.status(503).json({error:'not ready'});
  const {phone, order_number, status} = req.body;
  try {
    const sent = await sendWithFallback(phone, `Your order ${order_number || ''} update: ${status}\nThank you for shopping with Vend9ja.`);
    res.json({success:true, message_id: sent.key.id});
  } catch(e){ res.status(500).json({error: e.message}); }
});

app.post('/edit', async (req,res)=>{
  if(!isReady) return res.status(503).json({error:'not ready'});
  const {phone,message_id,message} = req.body;
  try {
    const jid = await getJid(phone);
    await sock.sendMessage(jid, {text: message, edit: {remoteJid: jid, id: message_id, fromMe: true}});
    res.json({success:true});
  } catch(e){ res.status(500).json({error: e.message}); }
});
app.post('/delete', async (req,res)=>{
  if(!isReady) return res.status(503).json({error:'not ready'});
  const {phone,message_id} = req.body;
  try {
    const jid = await getJid(phone);
    await sock.sendMessage(jid, {delete: {remoteJid: jid, id: message_id, fromMe: true}});
    res.json({success:true});
  } catch(e){ res.status(500).json({error: e.message}); }
});
app.get('/test', (req,res)=>{
  res.send(`<html><body style="font-family:sans-serif;max-width:400px;margin:40px auto;padding:20px"><h2>WhatsApp Test</h2><form action="/send-test" method="GET"><p>Phone:</p><input name="phone" placeholder="2348012345678" required style="width:100%;padding:10px;margin-bottom:10px"><p>Message:</p><input name="message" placeholder="Hello from bot" required style="width:100%;padding:10px;margin-bottom:10px"><button style="width:100%;padding:12px;background:#25D366;color:white;border:none;border-radius:8px">Send</button></form></body></html>`);
});
app.get('/send-test', async (req,res)=>{
  if(!isReady) return res.send('<h1>Not ready — wait small</h1>');
  const {phone, message} = req.query;
  if(!phone || !message) return res.send('<h1>Use: /send-test?phone=234...&message=Hello</h1>');
  try {
    const sent = await sendWithFallback(phone, message);
    res.send(`<h1>Sent ✅</h1><p>To: ${phone}</p><p>Message ID: ${sent.key.id}</p><p><a href="/test">Send another</a></p>`);
  } catch(e){ 
    console.log('SEND-TEST FINAL FAIL:', e.message);
    res.send(`<h1>Error: ${e.message}</h1><p>Check Render logs for JID tried</p>`); 
  }
});
app.get('/health', (req,res)=> res.json({ status: isReady ? 'ready' : 'not ready', uptime: process.uptime(), time: new Date().toISOString() }));
app.get('/', (req,res)=> res.json({status: isReady?'ready':'not ready', supabase: !!process.env.SUPABASE_URL}));
app.listen(PORT, ()=> console.log('running'));