const http = require('node:http');
const path = require('node:path');
const crypto = require('node:crypto');
const DOCMX_FORM_FIELDS = require('./data/docmx-form-fields.json');
const dns = require('node:dns');
const net = require('node:net');
const { promisify } = require('node:util');
const { Pool } = require('pg');
const Stripe = require('stripe');

dns.setDefaultResultOrder('ipv4first');
const scrypt = promisify(crypto.scrypt);
const pool = new Pool({ connectionString: process.env.DATABASE_URL, ssl: process.env.NODE_ENV === 'production' ? { rejectUnauthorized: false } : undefined, max: 10 });
const stripe = process.env.STRIPE_SECRET_KEY ? new Stripe(process.env.STRIPE_SECRET_KEY) : null;
const PORT = Number(process.env.PORT || 3000);
const SECRET = process.env.SESSION_SECRET;
if (!SECRET || SECRET.length < 32) throw new Error('SESSION_SECRET debe tener al menos 32 caracteres.');
const ROLES = ['user', 'admin'];
const STATUSES = ['pending', 'processing', 'completed', 'failed', 'cancelled'];
const DOCMX_PRICE_MARKUP = 6;

async function init() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS users (
      id BIGSERIAL PRIMARY KEY, name TEXT NOT NULL, email TEXT NOT NULL UNIQUE,
      password_hash TEXT NOT NULL, role TEXT NOT NULL DEFAULT 'user' CHECK (role IN ('user','operator','admin')),
      balance NUMERIC(12,2) NOT NULL DEFAULT 0 CHECK (balance >= 0), active BOOLEAN NOT NULL DEFAULT TRUE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    ALTER TABLE users DROP CONSTRAINT IF EXISTS users_role_check;
    UPDATE users SET role='user' WHERE role='operator';
    ALTER TABLE users ADD CONSTRAINT users_role_check CHECK (role IN ('user','admin'));
    CREATE TABLE IF NOT EXISTS services (
      id BIGSERIAL PRIMARY KEY, name TEXT NOT NULL, category TEXT NOT NULL DEFAULT 'General',
      description TEXT NOT NULL DEFAULT '', price NUMERIC(12,2) NOT NULL CHECK (price >= 0), provider_price NUMERIC(12,2), price_override BOOLEAN NOT NULL DEFAULT FALSE,
      eta TEXT NOT NULL DEFAULT '1–3 días hábiles', provider_service_id TEXT, form_fields JSONB NOT NULL DEFAULT '[]', active BOOLEAN NOT NULL DEFAULT TRUE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS user_service_prices (
      user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      service_id BIGINT NOT NULL REFERENCES services(id) ON DELETE CASCADE,
      price NUMERIC(12,2) NOT NULL CHECK (price >= 0 AND price <= 100000),
      updated_by BIGINT REFERENCES users(id) ON DELETE SET NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      PRIMARY KEY (user_id, service_id)
    );
    CREATE TABLE IF NOT EXISTS app_migrations (
      migration_key TEXT PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    ALTER TABLE services ADD COLUMN IF NOT EXISTS provider_service_id TEXT;
    ALTER TABLE services ADD COLUMN IF NOT EXISTS form_fields JSONB NOT NULL DEFAULT '[]';
    ALTER TABLE services ADD COLUMN IF NOT EXISTS provider_price NUMERIC(12,2);
    ALTER TABLE services ADD COLUMN IF NOT EXISTS price_override BOOLEAN NOT NULL DEFAULT FALSE;
    ALTER TABLE services ADD COLUMN IF NOT EXISTS price_markup NUMERIC(12,2) NOT NULL DEFAULT 0;
    UPDATE services SET provider_price=price WHERE provider_service_id IS NOT NULL AND provider_price IS NULL;
    CREATE UNIQUE INDEX IF NOT EXISTS services_provider_service_id_idx ON services(provider_service_id) WHERE provider_service_id IS NOT NULL;
    CREATE TABLE IF NOT EXISTS orders (
      id BIGSERIAL PRIMARY KEY, user_id BIGINT NOT NULL REFERENCES users(id), service_id BIGINT NOT NULL REFERENCES services(id),
      service_name TEXT NOT NULL, external_order_id TEXT, details JSONB NOT NULL DEFAULT '{}', status TEXT NOT NULL DEFAULT 'pending'
        CHECK (status IN ('pending','processing','completed','failed','cancelled')),
      credits NUMERIC(12,2) NOT NULL, admin_note TEXT NOT NULL DEFAULT '', provider_order_id TEXT, provider_external_order_id TEXT,
      provider_error TEXT NOT NULL DEFAULT '', document_url TEXT, documents JSONB NOT NULL DEFAULT '[]', provider_checked_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS credit_ledger (
      id BIGSERIAL PRIMARY KEY, user_id BIGINT NOT NULL REFERENCES users(id), order_id BIGINT REFERENCES orders(id),
      amount NUMERIC(12,2) NOT NULL, kind TEXT NOT NULL, note TEXT NOT NULL DEFAULT '', actor_id BIGINT REFERENCES users(id),
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS balance_topups (
      id UUID PRIMARY KEY, user_id BIGINT NOT NULL REFERENCES users(id), amount_cents INTEGER NOT NULL CHECK (amount_cents BETWEEN 5000 AND 2000000),
      currency TEXT NOT NULL DEFAULT 'mxn' CHECK (currency='mxn'), status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','paid','failed','expired')),
      request_key TEXT, payment_provider TEXT NOT NULL DEFAULT 'stripe' CHECK (payment_provider IN ('stripe','mercadopago')),
      stripe_session_id TEXT UNIQUE, stripe_payment_intent_id TEXT, mercadopago_preference_id TEXT UNIQUE, mercadopago_payment_id TEXT UNIQUE,
      checkout_url TEXT, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), paid_at TIMESTAMPTZ
    );
    ALTER TABLE balance_topups ADD COLUMN IF NOT EXISTS request_key TEXT;
    ALTER TABLE balance_topups ADD COLUMN IF NOT EXISTS payment_provider TEXT NOT NULL DEFAULT 'stripe';
    ALTER TABLE balance_topups ADD COLUMN IF NOT EXISTS mercadopago_preference_id TEXT;
    ALTER TABLE balance_topups ADD COLUMN IF NOT EXISTS mercadopago_payment_id TEXT;
    ALTER TABLE balance_topups ADD COLUMN IF NOT EXISTS checkout_url TEXT;
    CREATE UNIQUE INDEX IF NOT EXISTS balance_topups_mp_preference_idx ON balance_topups(mercadopago_preference_id) WHERE mercadopago_preference_id IS NOT NULL;
    CREATE UNIQUE INDEX IF NOT EXISTS balance_topups_mp_payment_idx ON balance_topups(mercadopago_payment_id) WHERE mercadopago_payment_id IS NOT NULL;
    CREATE UNIQUE INDEX IF NOT EXISTS balance_topups_user_request_key_idx ON balance_topups(user_id,request_key) WHERE request_key IS NOT NULL;
    CREATE INDEX IF NOT EXISTS balance_topups_user_created_idx ON balance_topups(user_id, created_at DESC);
    CREATE TABLE IF NOT EXISTS stripe_webhook_events (
      event_id TEXT PRIMARY KEY, event_type TEXT NOT NULL, received_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    ALTER TABLE orders ADD COLUMN IF NOT EXISTS external_order_id TEXT;
    ALTER TABLE orders ADD COLUMN IF NOT EXISTS provider_order_id TEXT;
    ALTER TABLE orders ADD COLUMN IF NOT EXISTS provider_external_order_id TEXT;
    ALTER TABLE orders ADD COLUMN IF NOT EXISTS provider_error TEXT NOT NULL DEFAULT '';
    ALTER TABLE orders ADD COLUMN IF NOT EXISTS document_url TEXT;
    ALTER TABLE orders ADD COLUMN IF NOT EXISTS documents JSONB NOT NULL DEFAULT '[]';
    ALTER TABLE orders ADD COLUMN IF NOT EXISTS provider_checked_at TIMESTAMPTZ;
    CREATE UNIQUE INDEX IF NOT EXISTS orders_provider_order_id_idx ON orders(provider_order_id) WHERE provider_order_id IS NOT NULL;
    CREATE UNIQUE INDEX IF NOT EXISTS orders_provider_external_order_idx ON orders(provider_external_order_id) WHERE provider_external_order_id IS NOT NULL;
    CREATE INDEX IF NOT EXISTS orders_user_created_idx ON orders(user_id, created_at DESC);
    CREATE UNIQUE INDEX IF NOT EXISTS orders_user_external_order_idx ON orders(user_id, external_order_id) WHERE external_order_id IS NOT NULL;
    CREATE INDEX IF NOT EXISTS ledger_user_created_idx ON credit_ledger(user_id, created_at DESC);
    CREATE TABLE IF NOT EXISTS announcements (
      id BIGSERIAL PRIMARY KEY, title TEXT NOT NULL, message TEXT NOT NULL,
      severity TEXT NOT NULL DEFAULT 'info' CHECK (severity IN ('info','warning','urgent')),
      source TEXT NOT NULL DEFAULT 'Portal', source_key TEXT UNIQUE,
      active BOOLEAN NOT NULL DEFAULT TRUE, created_by BIGINT REFERENCES users(id) ON DELETE SET NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS announcements_active_created_idx ON announcements(active, created_at DESC);
    INSERT INTO announcements(source_key,title,message,severity,source,active,created_at) VALUES
      ('docmx-infonavit-2026-12-09','Infonavit intermitente','Los servicios de Infonavit pueden estar lentos. Toma tus precauciones.','info','Portal',TRUE,'2026-12-09 10:55:00-07'),
      ('docmx-sat-2026-12-08','SAT lento','El SAT se encuentra lento debido a eventos de convivencia. Gracias por tu comprensión.','info','Portal',TRUE,'2026-12-08 10:00:00-07'),
      ('docmx-semanas-2026-11-30','Semanas subdelegación','Las semanas cotizadas de Subdelegación están saturadas. Gracias por tu comprensión.','info','Portal',TRUE,'2026-11-30 13:43:00-07')
    ON CONFLICT (source_key) DO NOTHING;
  `);
  const priceConn=await pool.connect();
  try{
    await priceConn.query('BEGIN');
    const applied=await priceConn.query('INSERT INTO app_migrations(migration_key) VALUES($1) ON CONFLICT DO NOTHING RETURNING migration_key',['all-service-prices-plus-6-mxn-2026-12-11']);
    if(applied.rowCount){
      await priceConn.query('UPDATE services SET price=price+$1,price_markup=price_markup+$1',[DOCMX_PRICE_MARKUP]);
      await priceConn.query('UPDATE user_service_prices SET price=price+$1,updated_at=NOW()',[DOCMX_PRICE_MARKUP]);
      console.log(`Ajuste único de $${DOCMX_PRICE_MARKUP} MXN aplicado a los precios del catálogo y personalizados.`);
    }
    await priceConn.query('COMMIT');
  }catch(error){await priceConn.query('ROLLBACK');throw error;}finally{priceConn.release();}
  if (process.env.ADMIN_EMAIL && process.env.ADMIN_PASSWORD) {
    if (process.env.ADMIN_PASSWORD.length < 14) throw new Error('ADMIN_PASSWORD debe tener al menos 14 caracteres.');
    const email = process.env.ADMIN_EMAIL.trim().toLowerCase();
    const found = await pool.query('SELECT id FROM users WHERE email=$1', [email]);
    if (!found.rowCount) {
      const hash = await hashPassword(process.env.ADMIN_PASSWORD);
      await pool.query("INSERT INTO users(name,email,password_hash,role) VALUES($1,$2,$3,'admin')", ['Administrador', email, hash]);
      console.log('Cuenta administradora inicial creada.');
    }
  }
  const adminBalanceConn=await pool.connect();
  try{
    await adminBalanceConn.query('BEGIN');
    const cleared=await adminBalanceConn.query("UPDATE users SET balance=0 WHERE role='admin' AND balance>0 RETURNING id,balance");
    for(const account of cleared.rows)await adminBalanceConn.query("INSERT INTO credit_ledger(user_id,amount,kind,note,actor_id) VALUES($1,$2,'adjustment',$3,$1)",[account.id,-Number(account.balance),'Saldo retirado: las cuentas de administrador no manejan créditos.']);
    await adminBalanceConn.query('COMMIT');
  }catch(error){await adminBalanceConn.query('ROLLBACK');throw error;}finally{adminBalanceConn.release();}
}
async function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = await scrypt(password, salt, 64);
  return `${salt}:${derived.toString('hex')}`;
}
async function verifyPassword(password, stored) {
  const [salt, key] = String(stored).split(':');
  if (!salt || !key) return false;
  const test = await scrypt(password, salt, 64);
  return crypto.timingSafeEqual(test, Buffer.from(key, 'hex'));
}
function sign(payload) {
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const sig = crypto.createHmac('sha256', SECRET).update(body).digest('base64url');
  return `${body}.${sig}`;
}
function readCookie(req, key) {
  const pair = (req.headers.cookie || '').split(';').map(x => x.trim()).find(x => x.startsWith(`${key}=`));
  return pair ? decodeURIComponent(pair.slice(key.length + 1)) : '';
}
function sessionPayload(token) {
  try {
    const [body, sig] = token.split('.');
    const expected = crypto.createHmac('sha256', SECRET).update(body).digest();
    const actual = Buffer.from(sig, 'base64url');
    if (actual.length !== expected.length || !crypto.timingSafeEqual(actual, expected)) return null;
    const data = JSON.parse(Buffer.from(body, 'base64url').toString());
    return data.exp > Date.now() ? data : null;
  } catch { return null; }
}
function send(res, code, data, headers = {}) {
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', ...headers });
  res.end(JSON.stringify(data));
}
function cookie(token, maxAge = 60 * 60 * 24 * 7) {
  return `portal_session=${encodeURIComponent(token)}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${maxAge}${process.env.NODE_ENV === 'production' ? '; Secure' : ''}`;
}
async function body(req) {
  let raw = ''; for await (const chunk of req) { raw += chunk; if (raw.length > 1_000_000) throw Object.assign(new Error('Solicitud demasiado grande.'), { status: 413 }); }
  return raw ? JSON.parse(raw) : {};
}
async function rawBody(req) { const chunks=[];let size=0;for await(const chunk of req){size+=chunk.length;if(size>1_000_000)throw Object.assign(new Error('Cuerpo demasiado grande.'),{status:413});chunks.push(chunk);}return Buffer.concat(chunks); }
const cleanUser = ({ id, name, email, role, balance, active, created_at }) => ({ id, name, email, role, balance: role==='admin'?0:Number(balance), active, createdAt: created_at });
function publicOrder(x){return{id:x.id,userId:x.user_id,customerName:x.customer_name,serviceId:x.service_id,serviceName:x.service_name,details:x.details,status:x.status,credits:Number(x.credits),adminNote:x.admin_note,external_order_id:x.external_order_id,providerOrderId:x.provider_order_id,providerExternalOrderId:x.provider_external_order_id,providerError:x.provider_error,documentUrl:x.document_url,documents:Array.isArray(x.documents)?x.documents:[],providerCheckedAt:x.provider_checked_at,isProviderOrder:Boolean(x.provider_external_order_id||x.provider_order_id),createdAt:x.created_at,updatedAt:x.updated_at};}
function orderDocumentUrls(order){return [...new Set([order.document_url,...(Array.isArray(order.documents)?order.documents:[])].filter(x=>typeof x==='string'&&x.startsWith('https://')))]}
function safeFilenamePart(value,max=60){return String(value??'').normalize('NFKD').replace(/[\u0300-\u036f]/g,'').replace(/[^A-Za-z0-9_-]+/g,'-').replace(/[-_]{2,}/g,'-').replace(/^[-_]+|[-_]+$/g,'').slice(0,max).replace(/[-_]+$/g,'');}
function orderDownloadFilename(order,index,extension){
  const formData=order.details?.formData&&typeof order.details.formData==='object'&&!Array.isArray(order.details.formData)?order.details.formData:{};
  const identifiers=[['curp','CURP'],['rfc','RFC'],['nss','NSS'],['idcif','IdCIF']];
  const normalizedFields=Object.entries(formData).reduce((fields,[key,value])=>{fields[String(key).toLowerCase()]=value;return fields;},{});
  const identity=identifiers.map(([key,label])=>{const value=normalizedFields[key];return typeof value==='string'&&value.trim()?`${label}-${safeFilenamePart(value,24)}`:''}).filter(Boolean).slice(0,2).join('-')||`folio-${safeFilenamePart(order.external_order_id,36)||order.id}`;
  const service=safeFilenamePart(order.service_name,48)||'tramite';
  return `${service}-${identity}-documento-${index+1}${extension}`;
}
function safeDocumentUrl(value){try{const url=value instanceof URL?value:new URL(value),hostname=url.hostname.toLowerCase().replace(/^\[|\]$/g,'');return url.protocol==='https:'&&!url.username&&!url.password&&(!url.port||url.port==='443')&&net.isIP(hostname)===0&&!/^(localhost|.*\.localhost|.*\.local|.*\.internal|.*\.lan)$/.test(hostname)}catch{return false}}
async function refundLocalOrder(conn,order,note,actorId=null){const exists=await conn.query("SELECT id FROM credit_ledger WHERE order_id=$1 AND kind='refund' LIMIT 1",[order.id]);if(exists.rowCount)return false;await conn.query("INSERT INTO credit_ledger(user_id,order_id,amount,kind,note,actor_id) VALUES($1,$2,$3,'refund',$4,$5)",[order.user_id,order.id,order.credits,note,actorId]);await conn.query('UPDATE users SET balance=balance+$1 WHERE id=$2',[order.credits,order.user_id]);return true;}
async function auth(req) {
  const session = sessionPayload(readCookie(req, 'portal_session'));
  if (!session) return null;
  const result = await pool.query('SELECT id,name,email,role,balance,active,created_at FROM users WHERE id=$1', [session.id]);
  return result.rowCount && result.rows[0].active ? cleanUser(result.rows[0]) : null;
}
function requireRole(user, roles) { return user && roles.includes(user.role); }
function validEmail(email) { return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(email || '')); }
function validText(value, max = 160) { return typeof value === 'string' && value.trim().length > 0 && value.trim().length <= max; }
class DocmxError extends Error { constructor(message,status=0,retryable=true,retryAfter=0){super(message);this.name='DocmxError';this.status=status;this.retryable=retryable;this.retryAfter=Math.max(0,Number(retryAfter)||0);} }
async function docmxRequest(endpoint,{method='GET',body:payload}={}) {
  const base=String(process.env.DOCMX_API_BASE||'').replace(/\/+$/,'');
  if(!base||!process.env.DOCMX_API_KEY)throw new DocmxError('Configura la URL base y la clave de la API en las variables de entorno de Render.',503,false);
  const controller=new AbortController(),timer=setTimeout(()=>controller.abort(),15000);
  try{
    const response=await fetch(`${base}${endpoint}`,{method,signal:controller.signal,headers:{'X-API-Key':process.env.DOCMX_API_KEY,'ngrok-skip-browser-warning':'1',...(payload?{'content-type':'application/json'}:{})},...(payload?{body:JSON.stringify(payload)}:{})});
    const parsed=await response.json().catch(()=>({}));
    if(!response.ok||parsed.success===false){const message=String(parsed.error?.message||parsed.error||parsed.message||`El proveedor respondió HTTP ${response.status}.`),retryAfter=Number(parsed.retry_after||response.headers.get('retry-after')||0);throw new DocmxError(message,response.status,response.status===408||response.status===429||response.status>=500,retryAfter);}
    return parsed.data??parsed;
  }catch(err){if(err instanceof DocmxError)throw err;throw new DocmxError('No se pudo confirmar la respuesta del proveedor. Reintenta con el mismo folio.',0,true);}finally{clearTimeout(timer);}
}
function normalizeProviderFields(input){
  let values=input,requiredKeys=null;
  if(typeof values==='string'){
    const raw=values.trim();
    try{values=JSON.parse(raw)}catch{values=raw.split(/[,;|\n]/).map(key=>key.trim()).filter(Boolean)}
  }
  // DocMX can return required_fields as a single string (for example, "curp").
  // JSON.parse('curp') fails, while JSON.parse('"curp"') returns a string;
  // normalize both cases into a list instead of silently dropping the field.
  if(typeof values==='string')values=values.split(/[,;|\n]/).map(key=>key.trim()).filter(Boolean);
  if(values&&typeof values==='object'&&!Array.isArray(values)){
    if(Array.isArray(values.required))requiredKeys=new Set(values.required.map(String));
    if(values.properties&&typeof values.properties==='object'&&!Array.isArray(values.properties))values=Object.entries(values.properties).map(([key,value])=>({key,...(value&&typeof value==='object'?value:{}),required:requiredKeys?requiredKeys.has(key):value?.required}));
    else{const nested=values.fields??values.form_fields??values.parameters??values.campos??values.inputs;if(Array.isArray(nested)||typeof nested==='string')values=nested;else values=Object.entries(values).map(([key,value])=>typeof value==='object'&&value?{key,...value}:{key,label:String(value||key)});}
  }
  if(!Array.isArray(values))return[];
  return values.slice(0,40).map(field=>{
    if(typeof field==='string')field={key:field};
    const key=String(field.key||field.name||field.field_name||field.field||field.id||field.code||'').trim();
    if(!/^[A-Za-z][A-Za-z0-9_]{0,49}$/.test(key))return null;
    const label=String(field.label||field.title||field.display_name||field.description||key.replace(/([a-z])([A-Z])/g,'$1 $2')).slice(0,80);
    const rawType=String(field.type||field.input_type||field.inputType||'').toLowerCase(),type=['email','number','tel','date','textarea'].includes(rawType)?rawType:'text';
    const rawMax=Number(field.maxLength||field.max_length||field.max||field.validation?.maxLength||200),maxLength=Math.min(500,Math.max(1,Number.isFinite(rawMax)?rawMax:200));
    const required=field.required!==false&&field.required!=='false'&&field.optional!==true;
    return{key,label,type,required,maxLength,placeholder:String(field.placeholder||field.example||'').slice(0,100)};
  }).filter(Boolean);
}
function providerFieldsOf(item){const candidates=[item.fields,item.form_fields,item.parameters,item.input_fields,item.campos,item.form_schema,item.schema,item.form,item.required_fields];return candidates.find(value=>Array.isArray(value)?value.length>0:typeof value==='string'?value.trim().length>0:Boolean(value&&typeof value==='object'&&Object.keys(value).length))??[];}
function fallbackDocmxFields(serviceId){return normalizeProviderFields(DOCMX_FORM_FIELDS[String(serviceId||'').toLowerCase()]||[]);}
function normalizeDocmxStatus(value){const status=String(value||'pending').toLowerCase();return STATUSES.includes(status)?status:'pending';}
function providerFolio(userId,externalOrderId){return`portal_${crypto.createHash('sha256').update(`${userId}:${externalOrderId}`).digest('hex').slice(0,48)}`;}
function serviceFormType(service) {
  const id = String(service.provider_service_id || '').toLowerCase();
  const name = String(service.name || '').toLowerCase();
  if (id === 'acta-nacimiento-730' || name.includes('acta de nacimiento')) return 'curp';
  if (id.includes('constancia-fiscal') || (name.includes('constancia') && name.includes('fiscal'))) return 'rfc-idcif';
  return null;
}
function validateOrderDetails(service, details) {
  const type = serviceFormType(service);
  const fields=Array.isArray(service.form_fields)?service.form_fields:[];
  if (!type&&!fields.length) { const providerId=String(service.provider_service_id||'').toLowerCase(),noFormData=Object.hasOwn(DOCMX_FORM_FIELDS,providerId)&&DOCMX_FORM_FIELDS[providerId].length===0; if(service.provider_service_id&&!noFormData)return 'El proveedor no publicó los campos de captura para este servicio; no se envió ni cobró.'; return null; }
  if (!details || !details.formData || typeof details.formData !== 'object'||Array.isArray(details.formData)) return 'Completa los campos requeridos del servicio.';
  const f = details.formData;
  if(fields.length){for(const field of fields){const value=String(f[field.key]??'').trim();if(field.required&&value.length===0)return`Falta el campo ${field.label}.`;if(value.length>field.maxLength)return`El campo ${field.label} supera ${field.maxLength} caracteres.`;if(!value)continue;const key=field.key.toLowerCase();if(key==='curp'&&!/^[A-Z0-9]{18}$/i.test(value))return'La CURP debe tener 18 caracteres alfanuméricos.';if(key==='rfc'&&!/^[A-ZÑ&]{3,4}\d{6}[A-Z0-9]{3}$/i.test(value))return'El RFC debe tener 12 o 13 caracteres con formato válido.';if(key==='idcif'&&!/^[A-Z0-9]{11}$/i.test(value))return'El IdCIF debe tener 11 caracteres alfanuméricos.';if(key==='nss'&&!/^\d{11}$/.test(value))return'El NSS debe tener 11 dígitos.';if(field.type==='email'&&!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value))return`El correo del campo ${field.label} no es válido.`;}return null;}
  if (!type) return null;
  if (type === 'curp' && !/^[A-Z0-9]{18}$/.test(String(f.curp || '').toUpperCase())) return 'La CURP debe tener 18 caracteres alfanuméricos.';
  if (type === 'rfc-idcif') {
    if (!/^[A-ZÑ&]{3,4}\d{6}[A-Z0-9]{3}$/.test(String(f.rfc || '').toUpperCase())) return 'El RFC debe tener 12 o 13 caracteres con formato válido.';
    if (!/^[A-Z0-9]{11}$/.test(String(f.idcif || '').toUpperCase())) return 'El IdCIF debe tener 11 caracteres alfanuméricos.';
  }
  return null;
}
async function applyDocmxUpdate(localOrderId,providerData,{providerOrderId=null,providerExternalOrderId=null,providerError=''}={}){
  const incoming=normalizeDocmxStatus(providerData.status),documentUrl=typeof providerData.document_url==='string'&&providerData.document_url.startsWith('https://')?providerData.document_url:null,documents=Array.isArray(providerData.documents)?providerData.documents.filter(x=>typeof x==='string'&&x.startsWith('https://')).slice(0,20):[];
  const conn=await pool.connect();
  try{
    await conn.query('BEGIN');
    const found=await conn.query('SELECT * FROM orders WHERE id=$1 FOR UPDATE',[localOrderId]);
    if(!found.rowCount){await conn.query('ROLLBACK');return null;}
    const order=found.rows[0],terminal=['completed','failed','cancelled'].includes(order.status),status=terminal?order.status:incoming;
    await conn.query('UPDATE orders SET status=$1,provider_order_id=COALESCE($2,provider_order_id),provider_external_order_id=COALESCE($3,provider_external_order_id),provider_error=$4,document_url=COALESCE($5,document_url),documents=CASE WHEN $6::jsonb <> \'[]\'::jsonb THEN $6::jsonb ELSE documents END,provider_checked_at=NOW(),updated_at=NOW() WHERE id=$7',[status,providerOrderId,providerExternalOrderId,String(providerError||providerData.error_message||'').slice(0,500),documentUrl,JSON.stringify(documents),order.id]);
    if(['failed','cancelled'].includes(status))await refundLocalOrder(conn,order,`Reembolso automático de solicitud #${order.id}`);
    const updated=await conn.query('SELECT id,status,provider_order_id,document_url,documents,provider_error,credits FROM orders WHERE id=$1',[order.id]);
    await conn.query('COMMIT');return updated.rows[0];
  }catch(err){await conn.query('ROLLBACK');throw err;}finally{conn.release();}
}
async function createDocmxOrderForLocal(localOrderId){
  const found=await pool.query('SELECT o.*,s.provider_service_id FROM orders o JOIN services s ON s.id=o.service_id WHERE o.id=$1',[localOrderId]);
  if(!found.rowCount)return null;
  const order=found.rows[0];if(!order.provider_service_id)return null;if(order.provider_order_id||['completed','failed','cancelled'].includes(order.status))return order;
  const providerExternalId=order.provider_external_order_id||providerFolio(order.user_id,order.external_order_id);
  try{
    const result=await docmxRequest('/api/b2b/orders',{method:'POST',body:{service_id:order.provider_service_id,form_data:order.details?.formData||{},external_order_id:providerExternalId}});
    const id=result.id??result.order_id;
    if(id==null)throw new DocmxError('El proveedor no devolvió el identificador de la orden; reintenta con el mismo folio.',0,true);
    return await applyDocmxUpdate(order.id,result,{providerOrderId:String(id),providerExternalOrderId:providerExternalId});
  }catch(err){
    if(err instanceof DocmxError&&!err.retryable){return await applyDocmxUpdate(order.id,{status:'failed',error_message:err.message},{providerExternalOrderId:providerExternalId,providerError:err.message});}
    await pool.query('UPDATE orders SET provider_external_order_id=COALESCE(provider_external_order_id,$1),provider_error=$2,provider_checked_at=NOW(),updated_at=NOW() WHERE id=$3',[providerExternalId,String(err.message||'No se pudo confirmar la conexión con el proveedor.').slice(0,500),order.id]);
    throw err;
  }
}


const docmxOrderQueue=[];
const docmxQueuedIds=new Set();
let processingDocmxQueue=false;
function scheduleDocmxOrder(localOrderId,delayMs=0){
  const id=String(localOrderId);if(!/^\d+$/.test(id)||docmxQueuedIds.has(id))return;
  docmxQueuedIds.add(id);
  const enqueue=()=>{docmxOrderQueue.push(id);void drainDocmxOrderQueue()};
  if(delayMs>0){const timer=setTimeout(enqueue,delayMs);timer.unref?.()}else setImmediate(enqueue);
}
async function drainDocmxOrderQueue(){
  if(processingDocmxQueue)return;processingDocmxQueue=true;
  try{
    while(docmxOrderQueue.length){const id=docmxOrderQueue.shift();let retryDelay=0;
      try{await createDocmxOrderForLocal(id)}catch(err){if(err.retryable){retryDelay=Math.max(5000,Math.min((Number(err.retryAfter)||10)*1000,900000));console.warn('DocMX order queued for background retry',{orderId:id,retryDelay})}}
      finally{docmxQueuedIds.delete(id);if(retryDelay)scheduleDocmxOrder(id,retryDelay)}
    }
  }finally{processingDocmxQueue=false;if(docmxOrderQueue.length)setImmediate(()=>void drainDocmxOrderQueue())}
}
async function resumePendingDocmxOrders(){
  const pending=await pool.query("SELECT o.id FROM orders o JOIN services s ON s.id=o.service_id WHERE s.provider_service_id IS NOT NULL AND o.status='pending' AND o.provider_order_id IS NULL ORDER BY o.created_at ASC LIMIT 500");
  pending.rows.forEach((row,index)=>scheduleDocmxOrder(row.id,Math.min(index*10,5000)));
}

async function handleStripeWebhook(req,res){
  if(!stripe||!process.env.STRIPE_WEBHOOK_SECRET)return send(res,503,{error:'Los pagos aún no están configurados.'});
  let raw;try{raw=await rawBody(req)}catch(err){return send(res,413,{error:err.message})}
  let event;try{event=stripe.webhooks.constructEvent(raw,req.headers['stripe-signature'],process.env.STRIPE_WEBHOOK_SECRET)}catch{return send(res,400,{error:'Firma de pago no válida.'})}
  const supported=['checkout.session.completed','checkout.session.async_payment_succeeded','checkout.session.async_payment_failed','checkout.session.expired'];
  if(!supported.includes(event.type))return send(res,200,{ok:true,ignored:true});
  const session=event.data?.object,topupId=String(session?.metadata?.topup_id||''),userId=String(session?.metadata?.user_id||'');
  if(!topupId)return send(res,200,{ok:true,ignored:true});
  if(!userId)return send(res,400,{error:'La sesión de pago no tiene una referencia válida.'});
  const conn=await pool.connect();
  try{
    await conn.query('BEGIN');
    const received=await conn.query('INSERT INTO stripe_webhook_events(event_id,event_type) VALUES($1,$2) ON CONFLICT DO NOTHING RETURNING event_id',[event.id,event.type]);
    if(!received.rowCount){await conn.query('COMMIT');return send(res,200,{ok:true,duplicate:true})}
    const found=await conn.query("SELECT * FROM balance_topups WHERE id=$1 AND user_id=$2 AND payment_provider='stripe' FOR UPDATE",[topupId,userId]);
    if(!found.rowCount){await conn.query('COMMIT');return send(res,200,{ok:true,ignored:true})}
    const topup=found.rows[0],paymentIntent=typeof session.payment_intent==='string'?session.payment_intent:session.payment_intent?.id||null;
    if(session.mode!=='payment'||session.currency!=='mxn'||Number(session.amount_total)!==Number(topup.amount_cents)||String(topup.user_id)!==userId||(topup.stripe_session_id&&topup.stripe_session_id!==session.id))throw Object.assign(new Error('Los datos del pago no coinciden con la recarga.'),{status:400});
    await conn.query('UPDATE balance_topups SET stripe_session_id=COALESCE(stripe_session_id,$1),stripe_payment_intent_id=COALESCE($2,stripe_payment_intent_id) WHERE id=$3',[session.id,paymentIntent,topup.id]);
    if(event.type==='checkout.session.async_payment_failed')await conn.query("UPDATE balance_topups SET status='failed' WHERE id=$1 AND status='pending'",[topup.id]);
    else if(event.type==='checkout.session.expired')await conn.query("UPDATE balance_topups SET status='expired' WHERE id=$1 AND status='pending'",[topup.id]);
    else if(session.payment_status==='paid'&&topup.status==='pending'){
      await conn.query('UPDATE users SET balance=balance+$1 WHERE id=$2',[Number(topup.amount_cents)/100,topup.user_id]);
      await conn.query("INSERT INTO credit_ledger(user_id,amount,kind,note) VALUES($1,$2,'credit',$3)",[topup.user_id,Number(topup.amount_cents)/100,'Recarga con Stripe']);
      await conn.query("UPDATE balance_topups SET status='paid',paid_at=NOW() WHERE id=$1",[topup.id]);
    }
    await conn.query('COMMIT');return send(res,200,{ok:true});
  }catch(err){await conn.query('ROLLBACK').catch(()=>{});console.error('Stripe webhook processing failed',{eventId:event.id,code:err.code||'unknown'});return send(res,err.status||500,{error:err.status?err.message:'No se pudo registrar el pago.'})}finally{conn.release()}
}

function verifyMercadoPagoSignature(signature,requestId,dataId,secret){
  if(!signature||!requestId||!dataId||!secret)return false;
  const parts=String(signature).split(',').map(part=>part.trim().split('='));
  const timestamp=parts.find(([key])=>key==='ts')?.[1],received=parts.filter(([key])=>key==='v1').map(([,value])=>value);
  if(!timestamp||!received.length||received.some(value=>!/^[0-9a-f]{64}$/i.test(value)))return false;
  let seconds=Number(timestamp);if(seconds>1e12)seconds/=1000;
  if(!Number.isFinite(seconds)||Math.abs(Date.now()/1000-seconds)>300)return false;
  const manifest=`id:${String(dataId).toLowerCase()};request-id:${requestId};ts:${timestamp};`;
  const expected=crypto.createHmac('sha256',secret).update(manifest).digest();
  return received.some(value=>{const actual=Buffer.from(value,'hex');return actual.length===expected.length&&crypto.timingSafeEqual(actual,expected)});
}

async function handleMercadoPagoWebhook(req,res,url){
  if(!process.env.MERCADOPAGO_ACCESS_TOKEN||!process.env.MERCADOPAGO_WEBHOOK_SECRET)return send(res,503,{error:'Mercado Pago todavía no está configurado.'});
  let raw;try{raw=await rawBody(req)}catch(err){return send(res,413,{error:err.message})}
  let event;try{event=JSON.parse(raw.toString('utf8'))}catch{return send(res,400,{error:'Cuerpo JSON inválido.'})}
  const topic=String(event.type||url.searchParams.get('type')||url.searchParams.get('topic')||'').toLowerCase();
  if(topic!=='payment')return send(res,200,{ok:true,ignored:true});
  const dataId=String(url.searchParams.get('data.id')||'');
  if(!verifyMercadoPagoSignature(req.headers['x-signature'],req.headers['x-request-id'],dataId,process.env.MERCADOPAGO_WEBHOOK_SECRET))return send(res,401,{error:'Firma de Mercado Pago no válida.'});
  let paymentResponse,payment;
  try{
    paymentResponse=await fetch(`https://api.mercadopago.com/v1/payments/${encodeURIComponent(dataId)}`,{headers:{authorization:`Bearer ${process.env.MERCADOPAGO_ACCESS_TOKEN}`,accept:'application/json'},signal:AbortSignal.timeout(15000)});
    payment=await paymentResponse.json().catch(()=>({}));
    if(!paymentResponse.ok)throw Object.assign(new Error('No se pudo consultar el pago.'),{status:paymentResponse.status});
  }catch(err){console.error('Mercado Pago payment lookup failed',{status:err.status||0,code:err.code||'unknown'});return send(res,502,{error:'No se pudo confirmar el pago con Mercado Pago.'})}
  if(String(payment.id)!==dataId||payment.status!=='approved')return send(res,200,{ok:true,ignored:true});
  const topupId=String(payment.external_reference||'');
  if(!topupId)return send(res,200,{ok:true,ignored:true});
  const conn=await pool.connect();
  try{
    await conn.query('BEGIN');
    const found=await conn.query("SELECT * FROM balance_topups WHERE id=$1 AND payment_provider='mercadopago' FOR UPDATE",[topupId]);
    if(!found.rowCount){await conn.query('COMMIT');return send(res,200,{ok:true,ignored:true})}
    const topup=found.rows[0],paidCents=Math.round(Number(payment.transaction_amount)*100);
    if(payment.currency_id!=='MXN'||paidCents!==Number(topup.amount_cents)||(topup.mercadopago_preference_id&&String(payment.preference_id)!==topup.mercadopago_preference_id)){await conn.query('COMMIT');console.warn('Mercado Pago payment did not match its top-up',{topupId,paymentId:dataId});return send(res,200,{ok:true,ignored:true})}
    if(topup.status==='pending'){
      await conn.query('UPDATE users SET balance=balance+$1 WHERE id=$2',[paidCents/100,topup.user_id]);
      await conn.query("INSERT INTO credit_ledger(user_id,amount,kind,note) VALUES($1,$2,'credit',$3)",[topup.user_id,paidCents/100,'Recarga con Mercado Pago']);
      await conn.query("UPDATE balance_topups SET status='paid',mercadopago_payment_id=$1,paid_at=NOW() WHERE id=$2 AND status='pending'",[dataId,topup.id]);
    }
    await conn.query('COMMIT');return send(res,200,{ok:true});
  }catch(err){await conn.query('ROLLBACK').catch(()=>{});console.error('Mercado Pago webhook processing failed',{paymentId:dataId,code:err.code||'unknown'});return send(res,500,{error:'No se pudo registrar el pago.'})}finally{conn.release()}
}

async function route(req, res) {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const p = url.pathname;
  if (req.method === 'GET' && p === '/api/health') return send(res, 200, { ok: true });
  if (req.method === 'GET' && p === '/') { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); return res.end(require('node:fs').readFileSync(path.join(__dirname, 'public', 'index.html'))); }
  if (req.method === 'GET' && p.startsWith('/')) {
    const file = p === '/' ? 'index.html' : path.basename(p);
    const staticTypes = { 'app.js':'text/javascript; charset=utf-8', 'styles.css':'text/css; charset=utf-8', 'logo.jpeg':'image/jpeg', 'logo-actas.svg':'image/svg+xml; charset=utf-8', 'logo-sat.svg':'image/svg+xml; charset=utf-8', 'logo-cfe.svg':'image/svg+xml; charset=utf-8', 'logo-curp.svg':'image/svg+xml; charset=utf-8', 'logo-imss.svg':'image/svg+xml; charset=utf-8', 'logo-infonavit.svg':'image/svg+xml; charset=utf-8', 'logo-afore.svg':'image/svg+xml; charset=utf-8', 'logo-vehiculos.svg':'image/svg+xml; charset=utf-8', 'logo-fotos.svg':'image/svg+xml; charset=utf-8', 'logo-streaming.svg':'image/svg+xml; charset=utf-8', 'logo-tramites.svg':'image/svg+xml; charset=utf-8' };
    const mime = staticTypes[file];
    if (mime) { res.writeHead(200, { 'content-type': mime, 'cache-control': file === 'logo.jpeg' ? 'public, max-age=86400' : 'no-cache' }); return res.end(require('node:fs').readFileSync(path.join(__dirname, 'public', file))); }
  }
  if(req.method==='POST'&&p==='/api/webhooks/mercadopago')return handleMercadoPagoWebhook(req,res,url);
  if(req.method==='POST'&&p==='/api/webhooks/stripe')return handleStripeWebhook(req,res);
  if(req.method==='POST'&&['/api/webhooks/docmx','/api/webhooks/provider'].includes(p)){
    if(!process.env.DOCMX_WEBHOOK_SECRET)return send(res,503,{error:'DOCMX_WEBHOOK_SECRET no está configurado.'});
    let raw;try{raw=await rawBody(req)}catch(err){return send(res,413,{error:err.message})}
    const signature=String(req.headers['x-docmx-signature']||''),expected=`sha256=${crypto.createHmac('sha256',process.env.DOCMX_WEBHOOK_SECRET).update(raw).digest('hex')}`;
    const sigBuf=Buffer.from(signature),expectedBuf=Buffer.from(expected);if(sigBuf.length!==expectedBuf.length||!crypto.timingSafeEqual(sigBuf,expectedBuf))return send(res,401,{error:'Firma del webhook no válida.'});
    let event;try{event=JSON.parse(raw.toString('utf8'))}catch{return send(res,400,{error:'Cuerpo JSON inválido.'})}
    const eventName=String(req.headers['x-docmx-event']||event.event||''),providerOrderId=String(event.order_id||event.id||''),providerExternalId=String(event.external_order_id||'');
    if(!['order.completed','order.failed'].includes(eventName))return send(res,200,{ok:true,ignored:true});
    const found=await pool.query('SELECT id FROM orders WHERE ($1<>\'\' AND provider_order_id=$1) OR ($2<>\'\' AND (provider_external_order_id=$2 OR external_order_id=$2)) ORDER BY id DESC LIMIT 1',[providerOrderId,providerExternalId]);
    if(!found.rowCount)return send(res,404,{error:'Orden no encontrada.'});
    if(eventName==='order.completed')event.status='completed';else if(eventName==='order.failed')event.status='failed';
    const updated=await applyDocmxUpdate(found.rows[0].id,event,{providerOrderId:providerOrderId||null,providerExternalOrderId:providerExternalId||null});
    return send(res,200,{ok:true,orderId:updated.id,status:updated.status});
  }
  if (req.method === 'POST' && p === '/api/auth/register') {
    const b = await body(req); const name = String(b.name || '').trim(); const email = String(b.email || '').trim().toLowerCase();
    if (!validText(name, 100) || !validEmail(email) || typeof b.password !== 'string' || b.password.length < 10 || b.password.length > 200) return send(res, 400, { error: 'Revisa tus datos. La contraseña debe tener al menos 10 caracteres.' });
    const hash = await hashPassword(b.password);
    try {
      const r = await pool.query("INSERT INTO users(name,email,password_hash) VALUES($1,$2,$3) RETURNING id", [name,email,hash]);
      return send(res, 201, { ok: true }, { 'set-cookie': cookie(sign({ id: r.rows[0].id, exp: Date.now() + 7 * 864e5 })) });
    } catch (e) { if (e.code === '23505') return send(res, 409, { error: 'Ese correo ya tiene una cuenta.' }); throw e; }
  }
  if (req.method === 'POST' && p === '/api/auth/login') {
    const b = await body(req); const email = String(b.email || '').trim().toLowerCase();
    const r = await pool.query('SELECT id,password_hash,active FROM users WHERE email=$1', [email]);
    if (!r.rowCount || !r.rows[0].active || !(await verifyPassword(String(b.password || ''), r.rows[0].password_hash))) return send(res, 401, { error: 'Correo o contraseña incorrectos.' });
    return send(res, 200, { ok: true }, { 'set-cookie': cookie(sign({ id: r.rows[0].id, exp: Date.now() + 7 * 864e5 })) });
  }
  if (req.method === 'POST' && p === '/api/auth/logout') return send(res, 200, { ok: true }, { 'set-cookie': cookie('', 0) });
  const user = await auth(req);
  if (req.method === 'GET' && p === '/api/auth/me') return user ? send(res, 200, { user }) : send(res, 401, { error: 'Inicia sesión.' });
  if (!user) return send(res, 401, { error: 'Inicia sesión para continuar.' });
  if(user.role==='admin'&&((req.method==='GET'&&['/api/ledger','/api/topups'].includes(p))||(req.method==='POST'&&['/api/stripe/checkout','/api/mercadopago/checkout','/api/orders','/api/orders/batch'].includes(p))))return send(res,403,{error:'Las cuentas de administrador no manejan saldo ni envían solicitudes.'});

  if (req.method === 'GET' && p === '/api/announcements') {
    const result=await pool.query('SELECT id,title,message,severity,CASE WHEN LOWER(source)=\'docmx\' THEN \'Portal\' ELSE source END AS source,active,created_at,updated_at FROM announcements WHERE active=TRUE ORDER BY created_at DESC,id DESC');
    return send(res,200,{announcements:result.rows.map(x=>({id:x.id,title:x.title,message:x.message,severity:x.severity,source:x.source,active:x.active,createdAt:x.created_at,updatedAt:x.updated_at}))});
  }
  if (user.role==='admin' && req.method==='GET' && p==='/api/admin/announcements') {
    const result=await pool.query('SELECT id,title,message,severity,CASE WHEN LOWER(source)=\'docmx\' THEN \'Portal\' ELSE source END AS source,active,created_at,updated_at FROM announcements ORDER BY created_at DESC,id DESC');
    return send(res,200,{announcements:result.rows.map(x=>({id:x.id,title:x.title,message:x.message,severity:x.severity,source:x.source,active:x.active,createdAt:x.created_at,updatedAt:x.updated_at}))});
  }
  if (user.role==='admin' && req.method==='POST' && p==='/api/admin/announcements') {
    const b=await body(req),title=String(b.title||'').trim(),message=String(b.message||'').trim(),severity=String(b.severity||'info');
    if(!validText(title,120)||!validText(message,800)||!['info','warning','urgent'].includes(severity))return send(res,400,{error:'Escribe un título, un aviso de hasta 800 caracteres y una prioridad válida.'});
    const result=await pool.query('INSERT INTO announcements(title,message,severity,source,active,created_by) VALUES($1,$2,$3,\'Portal\',$4,$5) RETURNING id,title,message,severity,source,active,created_at,updated_at',[title,message,severity,b.active!==false,user.id]);
    const x=result.rows[0];return send(res,201,{announcement:{id:x.id,title:x.title,message:x.message,severity:x.severity,source:x.source,active:x.active,createdAt:x.created_at,updatedAt:x.updated_at}});
  }
  if (user.role==='admin' && req.method==='PATCH' && /^\/api\/admin\/announcements\/\d+$/.test(p)) {
    const id=p.split('/').pop(),b=await body(req),hasTitle=Object.hasOwn(b,'title'),hasMessage=Object.hasOwn(b,'message'),hasSeverity=Object.hasOwn(b,'severity'),hasActive=Object.hasOwn(b,'active');
    const title=String(b.title||'').trim(),message=String(b.message||'').trim(),severity=String(b.severity||'');
    if((hasTitle&&!validText(title,120))||(hasMessage&&!validText(message,800))||(hasSeverity&&!['info','warning','urgent'].includes(severity))||(hasActive&&typeof b.active!=='boolean'))return send(res,400,{error:'Revisa el título, el aviso, la prioridad o su estado.'});
    if(!hasTitle&&!hasMessage&&!hasSeverity&&!hasActive)return send(res,400,{error:'No hay cambios para guardar.'});
    const result=await pool.query('UPDATE announcements SET title=COALESCE($1,title),message=COALESCE($2,message),severity=COALESCE($3,severity),active=COALESCE($4,active),updated_at=NOW() WHERE id=$5 RETURNING id,title,message,severity,source,active,created_at,updated_at',[hasTitle?title:null,hasMessage?message:null,hasSeverity?severity:null,hasActive?b.active:null,id]);
    if(!result.rowCount)return send(res,404,{error:'Anuncio no encontrado.'});const x=result.rows[0];return send(res,200,{announcement:{id:x.id,title:x.title,message:x.message,severity:x.severity,source:x.source,active:x.active,createdAt:x.created_at,updatedAt:x.updated_at}});
  }
  if(user.role==='admin'&&req.method==='GET'&&p==='/api/admin/docmx/balance'){
    try{return send(res,200,{balance:await docmxRequest('/api/b2b/balance')})}catch(err){return send(res,err.status===429?429:502,{error:err.message,retry_after:err.retryAfter||0},err.retryAfter?{'retry-after':String(err.retryAfter)}:{})}
  }
  if(user.role==='admin'&&req.method==='POST'&&p==='/api/admin/docmx/sync-catalog'){
    let result;try{result=await docmxRequest('/api/b2b/services')}catch(err){return send(res,err.status===429?429:502,{error:err.message,retry_after:err.retryAfter||0},err.retryAfter?{'retry-after':String(err.retryAfter)}:{})}
    const list=Array.isArray(result)?result:[result.services,result.catalog,result.items,result.data?.services,result.data?.items].find(Array.isArray);
    if(!list||!list.length)return send(res,502,{error:'El proveedor respondió sin una lista de servicios reconocible o vacía.'});
    const conn=await pool.connect();let synced=0,skipped=0,totalFields=0,withoutFields=0;const withoutFieldServices=[],noFormDataServices=[];
    try{await conn.query('BEGIN');for(const item of list){const providerId=String(item.service_id??item.id??'').trim(),name=String(item.name??item.title??'').trim(),category=String(item.category??item.group??'Otros').trim().slice(0,80),description=String(item.description??item.description_text??'Servicio disponible para solicitar.').trim().slice(0,500),price=Number(item.price??item.price_mxn),currency=String(item.currency??'MXN').toUpperCase(),eta=String(item.estimated_time??item.eta??'Por confirmar').trim().slice(0,80),providedFields=normalizeProviderFields(providerFieldsOf(item)),fields=providedFields.length?providedFields:fallbackDocmxFields(providerId);
      if(!validText(providerId,140)||!validText(name,140)||currency!=='MXN'||!Number.isFinite(price)||price<0||price>100000){skipped++;continue;}
      if(fields.length)totalFields+=fields.length;else if(Object.hasOwn(DOCMX_FORM_FIELDS,providerId.toLowerCase()))noFormDataServices.push({service_id:providerId,name});else{withoutFields++;withoutFieldServices.push({service_id:providerId,name});}
      await conn.query(`INSERT INTO services(name,category,description,price,provider_price,price_markup,eta,provider_service_id,form_fields,active) VALUES($1,$2,$3,$4+$9,$4,$9,$5,$6,$7::jsonb,TRUE) ON CONFLICT (provider_service_id) WHERE provider_service_id IS NOT NULL DO UPDATE SET name=EXCLUDED.name,category=EXCLUDED.category,description=EXCLUDED.description,price=CASE WHEN services.price_override THEN services.price ELSE EXCLUDED.provider_price+services.price_markup END,provider_price=EXCLUDED.provider_price,eta=EXCLUDED.eta,form_fields=CASE WHEN jsonb_array_length(EXCLUDED.form_fields)>0 OR $8::boolean THEN EXCLUDED.form_fields ELSE services.form_fields END,active=TRUE`,[name,category||'Otros',description||'Servicio disponible para solicitar.',price,eta||'Por confirmar',providerId,JSON.stringify(fields),Object.hasOwn(DOCMX_FORM_FIELDS,providerId.toLowerCase())&&DOCMX_FORM_FIELDS[providerId.toLowerCase()].length===0,DOCMX_PRICE_MARKUP]);synced++;
    }const providerIds=list.map(item=>String(item.service_id??item.id??'').trim()).filter(Boolean);if(providerIds.length)await conn.query('UPDATE services SET active=FALSE WHERE provider_service_id IS NOT NULL AND NOT (provider_service_id=ANY($1::text[]))',[providerIds]);await conn.query('COMMIT');return send(res,200,{ok:true,synced,skipped,total:list.length,totalFields,withoutFields,withoutFieldServices,noFormDataServices});}catch(err){await conn.query('ROLLBACK');throw err;}finally{conn.release();}
  }
  if (req.method === 'GET' && p === '/api/services') {
    const r = await pool.query('SELECT s.id,s.name,s.category,s.description,s.price AS base_price,COALESCE(usp.price,s.price) AS effective_price,s.provider_price,s.price_override,s.price_markup,s.eta,s.provider_service_id,s.form_fields FROM services s LEFT JOIN user_service_prices usp ON usp.service_id=s.id AND usp.user_id=$1 WHERE s.active=TRUE ORDER BY s.category,s.name',[user.id]);
    return send(res, 200, { services: r.rows.map(x => ({ id:x.id,name:x.name,category:x.category,description:x.description,price:Number(x.effective_price),eta:x.eta,provider_service_id:x.provider_service_id,form_fields:x.form_fields,no_form_data_required:Boolean(x.provider_service_id&&Object.hasOwn(DOCMX_FORM_FIELDS,String(x.provider_service_id).toLowerCase())&&DOCMX_FORM_FIELDS[String(x.provider_service_id).toLowerCase()].length===0),...(user.role==='admin'?{basePrice:Number(x.base_price),providerPrice:x.provider_price==null?null:Number(x.provider_price),providerSalePrice:x.provider_price==null?null:Number(x.provider_price)+Number(x.price_markup||0),priceOverride:x.price_override}: {}) })) });
  }
  if (req.method === 'GET' && p === '/api/orders') {
    const admin = requireRole(user, ['admin']);
    const r = admin
      ? await pool.query('SELECT o.*,u.name AS customer_name FROM orders o JOIN users u ON u.id=o.user_id ORDER BY o.created_at DESC LIMIT 200')
      : await pool.query('SELECT * FROM orders WHERE user_id=$1 ORDER BY created_at DESC LIMIT 100', [user.id]);
    return send(res, 200, { orders: r.rows.map(publicOrder) });
  }
  if(req.method==='GET'&&p==='/api/topups'){
    const result=await pool.query('SELECT id,amount_cents,status,created_at,paid_at FROM balance_topups WHERE user_id=$1 ORDER BY created_at DESC LIMIT 20',[user.id]);
    return send(res,200,{topups:result.rows.map(x=>({id:x.id,amount:Number(x.amount_cents)/100,status:x.status,createdAt:x.created_at,paidAt:x.paid_at}))});
  }
  if(req.method==='POST'&&p==='/api/stripe/checkout'){
    if(!stripe||!process.env.STRIPE_WEBHOOK_SECRET)return send(res,503,{error:'Las recargas todavía no están configuradas.'});
    const b=await body(req),amount=Number(b.amount),amountCents=Math.round(amount*100);
    if(!Number.isFinite(amount)||amountCents<20000||amountCents>250000||Math.abs(amount*100-amountCents)>0.000001)return send(res,400,{error:'Elige una recarga entre $200.00 y $2,500.00 MXN.'});
    const requestKey=String(req.headers['idempotency-key']||'');
    if(!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(requestKey))return send(res,400,{error:'No se recibió una clave de intento de pago válida.'});
    let appBase;try{appBase=new URL(process.env.PUBLIC_APP_URL||(process.env.NODE_ENV==='production'?'https://portal-tramites-zpax.onrender.com':`http://localhost:${PORT}`));if(process.env.NODE_ENV==='production'&&appBase.protocol!=='https:')throw new Error('HTTPS requerido.')}catch{return send(res,503,{error:'Configura la URL pública del portal para habilitar recargas.'})}
    const created=await pool.query(`INSERT INTO balance_topups(id,user_id,amount_cents,request_key) VALUES($1,$2,$3,$4) ON CONFLICT (user_id,request_key) WHERE request_key IS NOT NULL DO NOTHING RETURNING *`,[crypto.randomUUID(),user.id,amountCents,requestKey]);
    let topup=created.rows[0];
    if(!topup){const existing=await pool.query('SELECT * FROM balance_topups WHERE user_id=$1 AND request_key=$2',[user.id,requestKey]);topup=existing.rows[0];if(!topup)return send(res,409,{error:'No se pudo recuperar este intento de recarga.'});if(Number(topup.amount_cents)!==amountCents)return send(res,409,{error:'Esta clave ya se usó para otra cantidad. Inicia un nuevo intento.'});if(topup.status==='paid')return send(res,409,{error:'Esta recarga ya fue pagada y acreditada.'});if(topup.stripe_session_id){try{const oldSession=await stripe.checkout.sessions.retrieve(topup.stripe_session_id);if(oldSession.status==='open'&&oldSession.url)return send(res,200,{url:oldSession.url,topupId:topup.id,amount:amountCents/100});if(oldSession.status==='expired')await pool.query("UPDATE balance_topups SET status='expired' WHERE id=$1 AND status='pending'",[topup.id]);return send(res,409,{error:'Este intento ya terminó o venció. Inicia una nueva recarga.'})}catch(err){console.error('Stripe Checkout session lookup failed',{type:err.type||'unknown',code:err.code||'unknown'});return send(res,502,{error:'No se pudo recuperar el intento de pago. Inténtalo de nuevo.'})}}}
    const topupId=topup.id;
    try{
      const metadata={topup_id:topupId,user_id:String(user.id)},checkout=await stripe.checkout.sessions.create({mode:'payment',client_reference_id:String(user.id),line_items:[{price_data:{currency:'mxn',unit_amount:amountCents,product_data:{name:'Recarga de saldo',description:'Créditos para usar en Trámites Angelito'}},quantity:1}],metadata,payment_intent_data:{metadata},success_url:`${appBase.origin}/?recarga=ok&topup_id=${encodeURIComponent(topupId)}`,cancel_url:`${appBase.origin}/?recarga=cancelada&topup_id=${encodeURIComponent(topupId)}`},{idempotencyKey:`balance-topup-${topupId}`});
      if(!checkout.url)throw new Error('Stripe no devolvió la dirección de pago.');
      await pool.query("UPDATE balance_topups SET stripe_session_id=$1,status=CASE WHEN status='failed' THEN 'pending' ELSE status END WHERE id=$2",[checkout.id,topupId]);
      return send(res,201,{url:checkout.url,topupId,amount:amountCents/100});
    }catch(err){await pool.query("UPDATE balance_topups SET status='failed' WHERE id=$1 AND status='pending' AND stripe_session_id IS NULL",[topupId]).catch(()=>{});console.error('Stripe Checkout session creation failed',{type:err.type||'unknown',code:err.code||'unknown'});return send(res,502,{error:'No se pudo iniciar el pago. Inténtalo de nuevo.'})}
  }
  if(req.method==='POST'&&p==='/api/mercadopago/checkout'){
    if(!process.env.MERCADOPAGO_ACCESS_TOKEN||!process.env.MERCADOPAGO_WEBHOOK_SECRET)return send(res,503,{error:'Mercado Pago aún no está configurado.'});
    const b=await body(req),amount=Number(b.amount),amountCents=Math.round(amount*100);
    if(!Number.isFinite(amount)||amountCents<20000||amountCents>250000||Math.abs(amount*100-amountCents)>0.000001)return send(res,400,{error:'Elige una recarga entre $200.00 y $2,500.00 MXN.'});
    const requestKey=String(req.headers['idempotency-key']||'');
    if(!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(requestKey))return send(res,400,{error:'No se recibió una clave de intento de pago válida.'});
    let appBase;try{appBase=new URL(process.env.PUBLIC_APP_URL||(process.env.NODE_ENV==='production'?'https://portal-tramites-zpax.onrender.com':`http://localhost:${PORT}`));if(appBase.protocol!=='https:')throw new Error('Mercado Pago requiere HTTPS.')}catch{return send(res,503,{error:'Configura una URL pública HTTPS en PUBLIC_APP_URL para activar Mercado Pago.'})}
    const created=await pool.query(`INSERT INTO balance_topups(id,user_id,amount_cents,request_key,payment_provider) VALUES($1,$2,$3,$4,'mercadopago') ON CONFLICT (user_id,request_key) WHERE request_key IS NOT NULL DO NOTHING RETURNING *`,[crypto.randomUUID(),user.id,amountCents,requestKey]);
    let topup=created.rows[0];
    if(!topup){const existing=await pool.query('SELECT * FROM balance_topups WHERE user_id=$1 AND request_key=$2',[user.id,requestKey]);topup=existing.rows[0];if(!topup)return send(res,409,{error:'No se pudo recuperar este intento de recarga.'});if(topup.payment_provider!=='mercadopago'||Number(topup.amount_cents)!==amountCents)return send(res,409,{error:'Esta clave ya se usó para otra recarga. Inicia un nuevo intento.'});if(topup.status==='paid')return send(res,409,{error:'Esta recarga ya fue pagada y acreditada.'});if(topup.checkout_url)return send(res,200,{url:topup.checkout_url,topupId:topup.id,amount:amountCents/100});if(topup.mercadopago_preference_id){try{const oldResponse=await fetch(`https://api.mercadopago.com/checkout/preferences/${encodeURIComponent(topup.mercadopago_preference_id)}`,{headers:{authorization:`Bearer ${process.env.MERCADOPAGO_ACCESS_TOKEN}`,accept:'application/json'},signal:AbortSignal.timeout(15000)}),oldPreference=await oldResponse.json().catch(()=>({}));if(oldResponse.ok&&oldPreference.init_point){await pool.query('UPDATE balance_topups SET checkout_url=$1 WHERE id=$2',[oldPreference.init_point,topup.id]);return send(res,200,{url:oldPreference.init_point,topupId:topup.id,amount:amountCents/100})}}catch(err){console.error('Mercado Pago preference lookup failed',{code:err.code||'unknown'})}return send(res,502,{error:'No se pudo recuperar el checkout de Mercado Pago.'})}if(topup.status==='expired')return send(res,409,{error:'Este intento ya venció. Inicia una nueva recarga.'});if(topup.status==='failed')await pool.query("UPDATE balance_topups SET status='pending' WHERE id=$1 AND status='failed'",[topup.id]);}
    const topupId=topup.id;
    try{
      const preferenceBody={items:[{id:topupId,title:'Recarga de saldo · Trámites Angelito',quantity:1,currency_id:'MXN',unit_price:amountCents/100}],external_reference:topupId,metadata:{topup_id:topupId,user_id:String(user.id)},notification_url:`${appBase.origin}/api/webhooks/mercadopago`,back_urls:{success:`${appBase.origin}/?recarga=ok&topup_id=${encodeURIComponent(topupId)}`,pending:`${appBase.origin}/?recarga=pendiente&topup_id=${encodeURIComponent(topupId)}`,failure:`${appBase.origin}/?recarga=cancelada&topup_id=${encodeURIComponent(topupId)}`},auto_return:'approved'};
      const response=await fetch('https://api.mercadopago.com/checkout/preferences',{method:'POST',headers:{authorization:`Bearer ${process.env.MERCADOPAGO_ACCESS_TOKEN}`,'content-type':'application/json',accept:'application/json','x-idempotency-key':requestKey},body:JSON.stringify(preferenceBody),signal:AbortSignal.timeout(20000)}),preference=await response.json().catch(()=>({}));
      if(!response.ok||!preference.id||!preference.init_point)throw Object.assign(new Error('Mercado Pago no pudo crear el checkout.'),{providerStatus:response.status});
      await pool.query("UPDATE balance_topups SET mercadopago_preference_id=$1,checkout_url=$2,status=CASE WHEN status='failed' THEN 'pending' ELSE status END WHERE id=$3",[String(preference.id),preference.init_point,topupId]);
      return send(res,201,{url:preference.init_point,topupId,amount:amountCents/100});
    }catch(err){await pool.query("UPDATE balance_topups SET status='failed' WHERE id=$1 AND status='pending' AND mercadopago_preference_id IS NULL",[topupId]).catch(()=>{});console.error('Mercado Pago preference creation failed',{status:err.providerStatus||0,code:err.code||'unknown'});return send(res,502,{error:'No se pudo iniciar el pago con Mercado Pago. Inténtalo de nuevo.'})}
  }
  if(req.method==='GET'&&/^\/api\/orders\/\d+\/documents\/\d+\/download$/.test(p)){
    const [,orderId,indexText]=p.match(/^\/api\/orders\/(\d+)\/documents\/(\d+)\/download$/),manager=requireRole(user,['admin']);
    const found=await pool.query('SELECT * FROM orders WHERE id=$1',[orderId]);
    if(!found.rowCount||(!manager&&String(found.rows[0].user_id)!==String(user.id)))return send(res,404,{error:'Solicitud no encontrada.'});
    const order=found.rows[0],index=Number(indexText),documentUrl=orderDocumentUrls(order)[index];
    if(order.status!=='completed')return send(res,409,{error:'El documento estará disponible cuando la solicitud esté completada.'});
    if(!documentUrl)return send(res,404,{error:'No hay un documento disponible para descargar.'});
    if(!safeDocumentUrl(documentUrl))return send(res,502,{error:'La dirección del documento no es segura.'});
    let target=new URL(documentUrl),upstream=null;
    try{
      for(let redirects=0;redirects<=4;redirects++){
        upstream=await fetch(target,{redirect:'manual',signal:AbortSignal.timeout(25000),headers:{accept:'application/pdf, application/msword, application/vnd.openxmlformats-officedocument.wordprocessingml.document, application/octet-stream, */*','ngrok-skip-browser-warning':'1'}});
        if(![301,302,303,307,308].includes(upstream.status))break;
        const location=upstream.headers.get('location');await upstream.body?.cancel();
        if(!location||redirects===4)return send(res,502,{error:'El proveedor redirigió demasiadas veces la descarga.'});
        target=new URL(location,target);if(!safeDocumentUrl(target))return send(res,502,{error:'El proveedor devolvió una dirección de descarga no segura.'});
      }
      if(!upstream?.ok)return send(res,502,{error:'No se pudo descargar el documento. Vuelve a intentarlo.'});
      const declaredSize=Number(upstream.headers.get('content-length')||0),maxBytes=25*1024*1024;
      if(declaredSize>maxBytes){await upstream.body?.cancel();return send(res,413,{error:'El documento supera el límite de descarga de 25 MB.'});}
      const contentType=(upstream.headers.get('content-type')||'application/octet-stream').split(';')[0].trim().toLowerCase();
      if(contentType==='text/html')return send(res,502,{error:'El proveedor devolvió una página en lugar del documento. Vuelve a consultar la solicitud.'});
      const chunks=[];let byteLength=0;
      if(upstream.body)for await(const chunk of upstream.body){byteLength+=chunk.length;if(byteLength>maxBytes){await upstream.body.cancel();return send(res,413,{error:'El documento supera el límite de descarga de 25 MB.'});}chunks.push(Buffer.from(chunk));}
      const bytes=Buffer.concat(chunks),isPdf=bytes.subarray(0,5).toString('ascii')==='%PDF-',outputType=isPdf?'application/pdf':contentType||'application/octet-stream',extensions={'application/pdf':'.pdf','application/msword':'.doc','application/vnd.openxmlformats-officedocument.wordprocessingml.document':'.docx','application/vnd.ms-excel':'.xls','application/vnd.openxmlformats-officedocument.spreadsheetml.sheet':'.xlsx','image/png':'.png','image/jpeg':'.jpg','image/webp':'.webp'};
      const remoteExtension=path.extname(new URL(upstream.url||target.href).pathname).toLowerCase(),allowedExtensions=new Set(['.pdf','.doc','.docx','.xls','.xlsx','.png','.jpg','.jpeg','.webp']);
      const extension=isPdf?'.pdf':extensions[contentType]||(allowedExtensions.has(remoteExtension)?remoteExtension:'.bin'),filename=orderDownloadFilename(order,index,extension);
      res.writeHead(200,{'content-type':outputType,'content-length':String(bytes.length),'content-disposition':`attachment; filename="${filename}"`,'cache-control':'private, no-store','x-content-type-options':'nosniff'});return res.end(bytes);
    }catch(err){if(!res.headersSent)return send(res,502,{error:'No se pudo descargar el documento. Vuelve a intentarlo.'});res.destroy(err);return;}
  }
  if(req.method==='GET'&&/^\/api\/orders\/\d+$/.test(p)){
    const id=p.split('/').pop(),manage=requireRole(user,['admin']),found=await pool.query('SELECT o.*,s.provider_service_id FROM orders o JOIN services s ON s.id=o.service_id WHERE o.id=$1',[id]);
    if(!found.rowCount||(!manage&&String(found.rows[0].user_id)!==String(user.id)))return send(res,404,{error:'Solicitud no encontrada.'});
    let order=found.rows[0];if(!order.provider_service_id||['completed','failed','cancelled'].includes(order.status))return send(res,200,{order:publicOrder(order)});if(!order.provider_order_id&&docmxQueuedIds.has(String(order.id)))return send(res,200,{order:publicOrder(order),queued:true});
    const lastCheck=order.provider_checked_at?new Date(order.provider_checked_at).getTime():0,remaining=Math.ceil((lastCheck+30000-Date.now())/1000);
    if(remaining>0)return send(res,429,{error:'Espera antes de consultar de nuevo esta orden.',retry_after:remaining,order:publicOrder(order)},{'retry-after':String(remaining)});
    try{
      if(!order.provider_order_id){await createDocmxOrderForLocal(order.id);}
      else{const result=await docmxRequest(`/api/b2b/orders/${encodeURIComponent(order.provider_order_id)}`),data=result.order&&typeof result.order==='object'?result.order:result;if(data.status)await applyDocmxUpdate(order.id,data,{providerOrderId:String(data.id||data.order_id||order.provider_order_id),providerExternalOrderId:order.provider_external_order_id});else await pool.query('UPDATE orders SET provider_checked_at=NOW(),updated_at=NOW() WHERE id=$1',[order.id]);}
      order=(await pool.query('SELECT o.*,s.provider_service_id FROM orders o JOIN services s ON s.id=o.service_id WHERE o.id=$1',[id])).rows[0];
      return send(res,200,{order:publicOrder(order)});
    }catch(err){await pool.query('UPDATE orders SET provider_checked_at=NOW(),updated_at=NOW() WHERE id=$1',[order.id]);return send(res,err.status===429?429:502,{error:err.message,retryable:Boolean(err.retryable),retry_after:err.retryAfter||0,order:publicOrder(order)},err.retryAfter?{'retry-after':String(err.retryAfter)}:{});}
  }
  if(req.method==='DELETE'&&/^\/api\/orders\/\d+$/.test(p)){
    const id=p.split('/').pop(),manage=requireRole(user,['admin']),conn=await pool.connect();let order;
    try{const found=await conn.query('SELECT o.*,s.provider_service_id FROM orders o JOIN services s ON s.id=o.service_id WHERE o.id=$1',[id]);if(!found.rowCount||(!manage&&String(found.rows[0].user_id)!==String(user.id)))return send(res,404,{error:'Solicitud no encontrada.'});order=found.rows[0];}finally{conn.release();}
    if(order.status!=='pending')return send(res,409,{error:'Solo se pueden cancelar solicitudes pendientes.'});
    if(order.provider_service_id){
      if(!order.provider_order_id)return send(res,409,{error:'La orden todavía se está confirmando con el proveedor. Reintenta consultar antes de cancelar.'});
      try{await docmxRequest(`/api/b2b/orders/${encodeURIComponent(order.provider_order_id)}`,{method:'DELETE'});}catch(err){return send(res,err.status===409?409:err.status===429?429:502,{error:err.message,retryable:Boolean(err.retryable),retry_after:err.retryAfter||0});}
      const updated=await applyDocmxUpdate(order.id,{status:'cancelled'},{providerOrderId:order.provider_order_id,providerExternalOrderId:order.provider_external_order_id});
      return send(res,200,{ok:true,order:updated});
    }
    const tx=await pool.connect();try{await tx.query('BEGIN');const locked=await tx.query('SELECT * FROM orders WHERE id=$1 FOR UPDATE',[id]);if(!locked.rowCount){await tx.query('ROLLBACK');return send(res,404,{error:'Solicitud no encontrada.'});}if(locked.rows[0].status!=='pending'){await tx.query('ROLLBACK');return send(res,409,{error:'Solo se pueden cancelar solicitudes pendientes.'});}const o=locked.rows[0];await refundLocalOrder(tx,o,`Reembolso de solicitud #${o.id}`);const updated=await tx.query("UPDATE orders SET status='cancelled',updated_at=NOW() WHERE id=$1 RETURNING *",[id]);await tx.query('COMMIT');return send(res,200,{ok:true,order:publicOrder(updated.rows[0])});}catch(err){await tx.query('ROLLBACK');throw err;}finally{tx.release();}
  }
  if (req.method === 'POST' && p === '/api/orders') {
    const b=await body(req),externalOrderId=String(b.external_order_id||'');
    if(!/^[a-zA-Z0-9_-]{1,128}$/.test(externalOrderId))return send(res,400,{error:'Falta un external_order_id único (1–128 letras, números, guion o guion bajo).'});
    const conn=await pool.connect();let localOrderId,duplicate=false,balanceAfter=0;
    try{
      await conn.query('BEGIN');
      const account=await conn.query('SELECT balance FROM users WHERE id=$1 FOR UPDATE',[user.id]);balanceAfter=Number(account.rows[0].balance);
      const prior=await conn.query('SELECT id FROM orders WHERE user_id=$1 AND external_order_id=$2',[user.id,externalOrderId]);
      if(prior.rowCount){localOrderId=prior.rows[0].id;duplicate=true;await conn.query('COMMIT');}
      else{
        const service=await conn.query('SELECT s.*,COALESCE(usp.price,s.price) AS effective_price FROM services s LEFT JOIN user_service_prices usp ON usp.service_id=s.id AND usp.user_id=$2 WHERE s.id=$1 AND s.active=TRUE FOR SHARE OF s',[b.serviceId,user.id]);
        if(!service.rowCount){await conn.query('ROLLBACK');return send(res,404,{error:'Servicio no disponible.'});}
        const details=b.details&&typeof b.details==='object'&&!Array.isArray(b.details)?b.details:{};
        const detailsError=validateOrderDetails(service.rows[0],details);if(detailsError){await conn.query('ROLLBACK');return send(res,400,{error:detailsError});}
        const price=Number(service.rows[0].effective_price);if(Number(account.rows[0].balance)<price){await conn.query('ROLLBACK');return send(res,402,{error:'Créditos insuficientes.'});}balanceAfter-=price;
        const providerExternalId=service.rows[0].provider_service_id?providerFolio(user.id,externalOrderId):null;
        const order=await conn.query("INSERT INTO orders(user_id,service_id,service_name,external_order_id,provider_external_order_id,details,credits) VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING id",[user.id,service.rows[0].id,service.rows[0].name,externalOrderId,providerExternalId,JSON.stringify(details),price]);
        localOrderId=order.rows[0].id;await conn.query('UPDATE users SET balance=balance-$1 WHERE id=$2',[price,user.id]);
        await conn.query("INSERT INTO credit_ledger(user_id,order_id,amount,kind,note,actor_id) VALUES($1,$2,$3,'debit',$4,$1)",[user.id,localOrderId,-price,`Solicitud: ${service.rows[0].name}`]);
        await conn.query('COMMIT');
      }
    }catch(err){await conn.query('ROLLBACK');throw err;}finally{conn.release();}
    const stored=await pool.query('SELECT o.*,u.name AS customer_name FROM orders o JOIN users u ON u.id=o.user_id WHERE o.id=$1',[localOrderId]),order=stored.rows[0];
    scheduleDocmxOrder(localOrderId);
    return send(res,duplicate?200:201,{ok:true,orderId:localOrderId,external_order_id:externalOrderId,providerOrderId:order.provider_order_id||null,status:order.status,duplicate,balance:balanceAfter,processingQueued:Boolean(order.provider_external_order_id&&!order.provider_order_id),order:publicOrder(order)});
  }
  if (req.method === 'POST' && p === '/api/orders/batch') {
    const b=await body(req);
    if(!Array.isArray(b.orders)||b.orders.length<2||b.orders.length>10)return send(res,400,{error:'Un lote debe incluir entre 2 y 10 registros.'});
    const items=b.orders;
    if(items.some(x=>!x||!/^\d+$/.test(String(x.serviceId))||! /^[a-zA-Z0-9_-]{1,128}$/.test(String(x.external_order_id||'')))||new Set(items.map(x=>x.external_order_id)).size!==items.length)return send(res,400,{error:'Cada registro necesita servicio y folio único válido.'});
    if(new Set(items.map(x=>String(x.serviceId))).size!==1)return send(res,400,{error:'Todos los registros del lote deben ser del mismo servicio.'});
    const conn=await pool.connect();let orderIds=[],isDuplicate=false,serviceRow,balanceAfter=0;
    try{
      await conn.query('BEGIN');
      const account=await conn.query('SELECT balance FROM users WHERE id=$1 FOR UPDATE',[user.id]);balanceAfter=Number(account.rows[0].balance);
      const ids=items.map(x=>x.external_order_id);
      const existing=await conn.query('SELECT id,external_order_id FROM orders WHERE user_id=$1 AND external_order_id=ANY($2::text[])',[user.id,ids]);
      if(existing.rowCount===items.length){const byFolio=new Map(existing.rows.map(x=>[x.external_order_id,x.id]));orderIds=ids.map(x=>byFolio.get(x));isDuplicate=true;await conn.query('COMMIT');}
      else if(existing.rowCount){await conn.query('ROLLBACK');return send(res,409,{error:'El lote quedó parcialmente registrado; revisa tus solicitudes antes de reintentarlo.'});}
      else{
        const service=await conn.query('SELECT s.*,COALESCE(usp.price,s.price) AS effective_price FROM services s LEFT JOIN user_service_prices usp ON usp.service_id=s.id AND usp.user_id=$2 WHERE s.id=$1 AND s.active=TRUE FOR SHARE OF s',[items[0].serviceId,user.id]);
        if(!service.rowCount){await conn.query('ROLLBACK');return send(res,404,{error:'Servicio no disponible.'});}serviceRow=service.rows[0];
        const details=items.map(x=>x.details&&typeof x.details==='object'&&!Array.isArray(x.details)?x.details:{});
        for(const d of details){const err=validateOrderDetails(serviceRow,d);if(err){await conn.query('ROLLBACK');return send(res,400,{error:err});}}
        const price=Number(serviceRow.effective_price),total=price*items.length;balanceAfter-=total;
        if(Number(account.rows[0].balance)<total){await conn.query('ROLLBACK');return send(res,402,{error:'Saldo insuficiente para todo el lote.',balance:Number(account.rows[0].balance),required:total});}
        for(let i=0;i<items.length;i++){
          const externalProviderId=serviceRow.provider_service_id?providerFolio(user.id,items[i].external_order_id):null;
          const order=await conn.query("INSERT INTO orders(user_id,service_id,service_name,external_order_id,provider_external_order_id,details,credits) VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING id",[user.id,serviceRow.id,serviceRow.name,items[i].external_order_id,externalProviderId,JSON.stringify(details[i]),price]);
          orderIds.push(order.rows[0].id);await conn.query("INSERT INTO credit_ledger(user_id,order_id,amount,kind,note,actor_id) VALUES($1,$2,$3,'debit',$4,$1)",[user.id,order.rows[0].id,-price,`Solicitud: ${serviceRow.name}`]);
        }
        await conn.query('UPDATE users SET balance=balance-$1 WHERE id=$2',[total,user.id]);await conn.query('COMMIT');
      }
    }catch(e){await conn.query('ROLLBACK');throw e;}finally{conn.release();}
    const saved=await pool.query('SELECT o.*,u.name AS customer_name FROM orders o JOIN users u ON u.id=o.user_id WHERE o.id=ANY($1::bigint[])',[orderIds]),byId=new Map(saved.rows.map(o=>[String(o.id),o]));
    const orders=orderIds.map(id=>byId.get(String(id))).filter(Boolean);orderIds.forEach(scheduleDocmxOrder);
    return send(res,isDuplicate?200:201,{ok:true,duplicate:isDuplicate,orderIds,balance:balanceAfter,orders:orders.map(publicOrder)});
  }
  if (req.method === 'GET' && p === '/api/ledger') {
    const targetId = requireRole(user,['admin']) && url.searchParams.get('userId') ? url.searchParams.get('userId') : user.id;
    const r=await pool.query('SELECT l.*,u.name AS customer_name FROM credit_ledger l JOIN users u ON u.id=l.user_id WHERE l.user_id=$1 ORDER BY l.created_at DESC LIMIT 100',[targetId]);
    return send(res,200,{entries:r.rows.map(x=>({id:x.id,userId:x.user_id,customerName:x.customer_name,amount:Number(x.amount),kind:x.kind,note:x.note,createdAt:x.created_at}))});
  }
  if(user.role==='admin'&&req.method==='GET'&&/^\/api\/admin\/users\/\d+\/activity$/.test(p)) {
    const userId=p.split('/')[4],target=await pool.query('SELECT id,name,email,role,balance,active,created_at FROM users WHERE id=$1',[userId]);
    if(!target.rowCount)return send(res,404,{error:'Usuario no encontrado.'});
    if(target.rows[0].role==='admin')return send(res,403,{error:'Las cuentas de administrador no manejan saldo.'});
    const [summary,entries]=await Promise.all([
      pool.query(`SELECT COUNT(*)::int AS movement_count,COUNT(*) FILTER (WHERE kind='debit')::int AS charge_count,
        COALESCE(SUM(CASE WHEN kind='debit' AND amount<0 THEN -amount ELSE 0 END),0) AS charged,
        COALESCE(SUM(CASE WHEN kind='refund' AND amount>0 THEN amount ELSE 0 END),0) AS refunded,
        COALESCE(SUM(CASE WHEN kind='adjustment' AND amount<0 THEN -amount ELSE 0 END),0) AS deductions,
        COALESCE(SUM(CASE WHEN kind='credit' AND amount>0 THEN amount ELSE 0 END),0) AS credited,
        MAX(created_at) AS last_movement_at
        FROM credit_ledger WHERE user_id=$1`,[userId]),
      pool.query(`SELECT l.id,l.order_id,l.amount,l.kind,l.note,l.created_at,
        o.service_name,o.status AS order_status,a.name AS actor_name
        FROM credit_ledger l LEFT JOIN orders o ON o.id=l.order_id
        LEFT JOIN users a ON a.id=l.actor_id
        WHERE l.user_id=$1 ORDER BY l.created_at DESC,l.id DESC LIMIT 150`,[userId])
    ]);
    const totals=summary.rows[0],charged=Number(totals.charged),refunded=Number(totals.refunded);
    return send(res,200,{
      user:{id:target.rows[0].id,name:target.rows[0].name,email:target.rows[0].email,role:target.rows[0].role,balance:Number(target.rows[0].balance),active:target.rows[0].active,createdAt:target.rows[0].created_at},
      totals:{movementCount:Number(totals.movement_count),chargeCount:Number(totals.charge_count),charged,refunded,netSpent:Math.max(0,charged-refunded),deductions:Number(totals.deductions),credited:Number(totals.credited),lastMovementAt:totals.last_movement_at},
      entries:entries.rows.map(x=>({id:x.id,orderId:x.order_id,amount:Number(x.amount),kind:x.kind,note:x.note,createdAt:x.created_at,serviceName:x.service_name,orderStatus:x.order_status,actorName:x.actor_name}))
    });
  }
  if(user.role==='admin'&&req.method==='GET'&&/^\/api\/admin\/users\/\d+\/service-prices$/.test(p)) {
    const userId=p.split('/')[4],target=await pool.query('SELECT id,name,email,role,balance,active,created_at FROM users WHERE id=$1',[userId]);
    if(!target.rowCount)return send(res,404,{error:'Usuario no encontrado.'});
    const result=await pool.query('SELECT s.id,s.name,s.category,s.price AS base_price,s.provider_price,s.price_markup,usp.price AS custom_price,COALESCE(usp.price,s.price) AS effective_price FROM services s LEFT JOIN user_service_prices usp ON usp.service_id=s.id AND usp.user_id=$1 WHERE s.active=TRUE ORDER BY s.category,s.name',[userId]);
    return send(res,200,{user:cleanUser(target.rows[0]),services:result.rows.map(x=>({serviceId:x.id,name:x.name,category:x.category,basePrice:Number(x.base_price),providerPrice:x.provider_price==null?null:Number(x.provider_price),priceMarkup:Number(x.price_markup||0),providerSalePrice:x.provider_price==null?null:Number(x.provider_price),customPrice:x.custom_price==null?null:Number(x.custom_price),price:Number(x.effective_price),hasOverride:x.custom_price!=null}))});
  }
  if(user.role==='admin'&&req.method==='PATCH'&&/^\/api\/admin\/users\/\d+\/provider-cost-prices$/.test(p)) {
    const userId=p.split('/')[4],target=await pool.query('SELECT id,role FROM users WHERE id=$1',[userId]);
    if(!target.rowCount)return send(res,404,{error:'Usuario no encontrado.'});
    if(target.rows[0].role==='admin')return send(res,400,{error:'Las cuentas de administrador no manejan precios por usuario.'});
    const applied=await pool.query(`INSERT INTO user_service_prices(user_id,service_id,price,updated_by)
      SELECT $1,s.id,s.provider_price,$2 FROM services s
      WHERE s.active=TRUE AND s.provider_price IS NOT NULL
      ON CONFLICT(user_id,service_id) DO UPDATE SET price=EXCLUDED.price,updated_by=EXCLUDED.updated_by,updated_at=NOW()
      RETURNING service_id`,[userId,user.id]);
    return send(res,200,{ok:true,updated:applied.rowCount});
  }
  if(user.role==='admin'&&req.method==='PATCH'&&/^\/api\/admin\/users\/\d+\/service-prices\/\d+$/.test(p)) {
    const parts=p.split('/'),userId=parts[4],serviceId=parts[6],b=await body(req);
    const target=await pool.query('SELECT id FROM users WHERE id=$1',[userId]);if(!target.rowCount)return send(res,404,{error:'Usuario no encontrado.'});
    const service=await pool.query('SELECT id,provider_price FROM services WHERE id=$1',[serviceId]);if(!service.rowCount)return send(res,404,{error:'Servicio no encontrado.'});
    if(b.useGeneral===true){await pool.query('DELETE FROM user_service_prices WHERE user_id=$1 AND service_id=$2',[userId,serviceId]);return send(res,200,{ok:true,useGeneral:true});}
    if(b.useProviderPrice===true){if(service.rows[0].provider_price==null)return send(res,400,{error:'Este servicio no tiene un costo de proveedor disponible.'});const applied=await pool.query(`INSERT INTO user_service_prices(user_id,service_id,price,updated_by) SELECT $1,s.id,s.provider_price,$3 FROM services s WHERE s.id=$2 AND s.provider_price IS NOT NULL ON CONFLICT(user_id,service_id) DO UPDATE SET price=EXCLUDED.price,updated_by=EXCLUDED.updated_by,updated_at=NOW() RETURNING price`,[userId,serviceId,user.id]);return send(res,200,{ok:true,price:Number(applied.rows[0].price),useProviderPrice:true});}
    const price=Number(b.price);if(b.price===undefined||b.price===null||String(b.price).trim()===''||!Number.isFinite(price)||price<0||price>100000)return send(res,400,{error:'El precio personalizado debe estar entre $0 y $100,000 MXN.'});
    await pool.query('INSERT INTO user_service_prices(user_id,service_id,price,updated_by) VALUES($1,$2,$3,$4) ON CONFLICT(user_id,service_id) DO UPDATE SET price=EXCLUDED.price,updated_by=EXCLUDED.updated_by,updated_at=NOW()',[userId,serviceId,price,user.id]);
    return send(res,200,{ok:true,price});
  }
  if (user.role === 'admin' && req.method === 'GET' && p === '/api/admin/users') {
    const r=await pool.query('SELECT id,name,email,role,balance,active,created_at FROM users ORDER BY created_at DESC LIMIT 300'); return send(res,200,{users:r.rows.map(cleanUser)});
  }
  if (user.role === 'admin' && req.method === 'PATCH' && /^\/api\/admin\/users\/\d+$/.test(p)) {
    const id=p.split('/').pop(), b=await body(req); const conn=await pool.connect();
    try { await conn.query('BEGIN'); const found=await conn.query('SELECT id,role,balance FROM users WHERE id=$1 FOR UPDATE',[id]); if(!found.rowCount){await conn.query('ROLLBACK');return send(res,404,{error:'Usuario no encontrado.'});}
      if (b.role && !ROLES.includes(b.role)) {await conn.query('ROLLBACK');return send(res,400,{error:'Rol inválido.'});}
      if (String(id)===String(user.id)&&((b.role&&b.role!=='admin')||b.active===false)) {await conn.query('ROLLBACK');return send(res,400,{error:'No puedes quitarte el rol de administrador ni pausar tu propia cuenta.'});}
       if(b.creditDelta!==undefined&&(found.rows[0].role==='admin'||b.role==='admin')){await conn.query('ROLLBACK');return send(res,400,{error:'Las cuentas de administrador no manejan saldo.'});}
       if(b.role==='admin'&&found.rows[0].role!=='admin'){const pending=await conn.query("SELECT 1 FROM balance_topups WHERE user_id=$1 AND status='pending' LIMIT 1",[id]);if(pending.rowCount){await conn.query('ROLLBACK');return send(res,409,{error:'Resuelve las recargas pendientes antes de asignar el rol de administrador.'});}}
      if (b.role || typeof b.active === 'boolean') await conn.query('UPDATE users SET role=COALESCE($1,role),active=COALESCE($2,active) WHERE id=$3',[b.role || null,typeof b.active==='boolean'?b.active:null,id]);
       if(b.role==='admin'&&found.rows[0].role!=='admin'&&Number(found.rows[0].balance)>0){const amount=Number(found.rows[0].balance);await conn.query('UPDATE users SET balance=0 WHERE id=$1',[id]);await conn.query("INSERT INTO credit_ledger(user_id,amount,kind,note,actor_id) VALUES($1,$2,'adjustment',$3,$4)",[id,-amount,'Saldo retirado al asignar el rol de administrador.',user.id]);}
      if (b.creditDelta !== undefined) { const delta=Number(b.creditDelta); if(!Number.isFinite(delta)||delta===0||Math.abs(delta)>100000){await conn.query('ROLLBACK');return send(res,400,{error:'Cantidad de créditos inválida.'});}
        const u=await conn.query('SELECT balance FROM users WHERE id=$1',[id]); if(Number(u.rows[0].balance)+delta<0){await conn.query('ROLLBACK');return send(res,400,{error:'El saldo no puede ser negativo.'});}
        await conn.query('UPDATE users SET balance=balance+$1 WHERE id=$2',[delta,id]); await conn.query('INSERT INTO credit_ledger(user_id,amount,kind,note,actor_id) VALUES($1,$2,$3,$4,$5)',[id,delta,delta>0?'credit':'adjustment',String(b.note||'Ajuste administrativo').slice(0,200),user.id]); }
      const updated=await conn.query('SELECT id,name,email,role,balance,active,created_at FROM users WHERE id=$1',[id]); await conn.query('COMMIT'); return send(res,200,{user:cleanUser(updated.rows[0])});
    } catch(e){await conn.query('ROLLBACK');throw e;}finally{conn.release();}
  }
  if (user.role === 'admin' && req.method === 'POST' && p === '/api/admin/services/import') {
    const b=await body(req); if(!Array.isArray(b.services)||!b.services.length||b.services.length>1000)return send(res,400,{error:'El archivo debe contener de 1 a 1000 servicios.'});
    const services=[];
    for(let i=0;i<b.services.length;i++){
      const s=b.services[i];if(!s||typeof s!=='object'||Array.isArray(s))return send(res,400,{error:`Fila ${i+1}: se esperaba un objeto de servicio.`});
      const providerServiceId=s.service_id==null?'':String(s.service_id).trim(),name=String(s.name||'').trim(),isProviderFormat=Object.hasOwn(s,'service_id')||Object.hasOwn(s,'estimated_time')||Object.hasOwn(s,'required_fields'),category=String(s.category||(isProviderFormat?'Otros':'')).trim(),description=String(s.description||(isProviderFormat?'Servicio disponible para solicitar.':'' )).trim(),eta=String(s.eta||s.estimated_time||(isProviderFormat?'Por confirmar':'')).trim(),price=Number(s.price??s.price_mxn??s.base_price),currency=String(s.currency||'MXN').trim().toUpperCase(),providedFields=normalizeProviderFields(providerFieldsOf(s)),fields=providedFields.length?providedFields:fallbackDocmxFields(providerServiceId);
      if(!validText(name,140))return send(res,400,{error:`Fila ${i+1}: nombre inválido.`});
      if(isProviderFormat&&(!validText(providerServiceId,140)||currency!=='MXN'))return send(res,400,{error:`Fila ${i+1}: service_id es obligatorio y currency debe ser MXN.`});
      if(!validText(category,80)||!validText(description,500)||!validText(eta,80)||!Number.isFinite(price)||price<0||price>100000)return send(res,400,{error:`Fila ${i+1}: categoría, descripción, tiempo o precio inválido.`});
      services.push({providerServiceId:providerServiceId||null,name,category,description,eta,price,fields});
    }
    const conn=await pool.connect();let imported=0,updated=0,skipped=0;
    try{await conn.query('BEGIN');for(const s of services){if(s.providerServiceId){const existing=await conn.query('SELECT id FROM services WHERE provider_service_id=$1 LIMIT 1',[s.providerServiceId]);if(existing.rowCount){await conn.query(`UPDATE services SET name=$1,category=$2,description=$3,price=CASE WHEN price_override THEN price ELSE $4+price_markup END,provider_price=$4,eta=$5,form_fields=CASE WHEN jsonb_array_length($6::jsonb)>0 THEN $6::jsonb ELSE form_fields END,active=TRUE WHERE id=$7`,[s.name,s.category,s.description,s.price,s.eta,JSON.stringify(s.fields),existing.rows[0].id]);updated++;continue}}else{const duplicate=await conn.query('SELECT id FROM services WHERE provider_service_id IS NULL AND LOWER(name)=LOWER($1) AND LOWER(category)=LOWER($2) LIMIT 1',[s.name,s.category]);if(duplicate.rowCount){skipped++;continue}}await conn.query('INSERT INTO services(name,category,description,price,provider_price,price_markup,eta,provider_service_id,form_fields) VALUES($1,$2,$3,CASE WHEN $6::text IS NULL THEN $4 ELSE $4+$8 END,CASE WHEN $6::text IS NULL THEN NULL ELSE $4 END,CASE WHEN $6::text IS NULL THEN 0 ELSE $8 END,$5,$6,$7::jsonb)',[s.name,s.category,s.description,s.price,s.eta,s.providerServiceId,JSON.stringify(s.fields),DOCMX_PRICE_MARKUP]);imported++;}await conn.query('COMMIT');return send(res,201,{ok:true,imported,updated,skipped,withoutFields:services.filter(s=>!s.fields.length).length});}catch(e){await conn.query('ROLLBACK');throw e;}finally{conn.release();}
  }
  if (user.role === 'admin' && req.method === 'POST' && p === '/api/admin/services') {
    const b=await body(req); if(!validText(b.name,140)||!validText(b.category,80)||!Number.isFinite(Number(b.price))||Number(b.price)<0) return send(res,400,{error:'Completa nombre, categoría y precio válido.'});
    const r=await pool.query('INSERT INTO services(name,category,description,price,eta) VALUES($1,$2,$3,$4,$5) RETURNING *',[b.name.trim(),b.category.trim(),String(b.description||'').slice(0,500),Number(b.price),String(b.eta||'1–3 días hábiles').slice(0,80)]);
    return send(res,201,{service:r.rows[0]});
  }
  if (user.role === 'admin' && req.method === 'PATCH' && /^\/api\/admin\/services\/\d+$/.test(p)) {
    const id=p.split('/').pop(),b=await body(req),hasPrice=Object.hasOwn(b,'price'),useProviderPrice=b.useProviderPrice===true;
    if(hasPrice&&(!Number.isFinite(Number(b.price))||Number(b.price)<0||Number(b.price)>100000))return send(res,400,{error:'El precio debe estar entre $0 y $100,000 MXN.'});
    if(useProviderPrice&&!hasPrice){const r=await pool.query('UPDATE services SET price=provider_price+price_markup,price_override=FALSE,active=COALESCE($1,active) WHERE id=$2 AND provider_price IS NOT NULL RETURNING id,price',[typeof b.active==='boolean'?b.active:null,id]);return r.rowCount?send(res,200,{ok:true,service:r.rows[0]}):send(res,404,{error:'No se encontró un precio del proveedor para este servicio.'});}
    if(hasPrice){const r=await pool.query('UPDATE services SET price=$1,price_override=(provider_service_id IS NOT NULL),active=COALESCE($2,active) WHERE id=$3 RETURNING id,price,price_override',[Number(b.price),typeof b.active==='boolean'?b.active:null,id]);return r.rowCount?send(res,200,{ok:true,service:r.rows[0]}):send(res,404,{error:'Servicio no encontrado.'});}
    if(typeof b.active==='boolean'){const r=await pool.query('UPDATE services SET active=$1 WHERE id=$2 RETURNING id',[b.active,id]);return r.rowCount?send(res,200,{ok:true}):send(res,404,{error:'Servicio no encontrado.'});}
    return send(res,400,{error:'No hay cambios para guardar.'});
  }
  if (requireRole(user,['admin']) && req.method === 'PATCH' && /^\/api\/admin\/orders\/\d+$/.test(p)) {
    const id=p.split('/').pop(),b=await body(req); if(!STATUSES.includes(b.status)) return send(res,400,{error:'Estado inválido.'});
    const conn=await pool.connect(); try { await conn.query('BEGIN'); const q=await conn.query('SELECT o.*,s.provider_service_id FROM orders o JOIN services s ON s.id=o.service_id WHERE o.id=$1 FOR UPDATE OF o',[id]); if(!q.rowCount){await conn.query('ROLLBACK');return send(res,404,{error:'Solicitud no encontrada.'});} const o=q.rows[0];
      if(o.provider_service_id){await conn.query('ROLLBACK');return send(res,409,{error:'El estado de esta solicitud se actualiza con el webhook o consultando la orden.'});}
      if(['failed','cancelled','completed'].includes(o.status)&&o.status!==b.status){await conn.query('ROLLBACK');return send(res,409,{error:'Una solicitud terminada no puede cambiar de estado.'});}
      if(['failed','cancelled'].includes(b.status)&&!['failed','cancelled'].includes(o.status))await refundLocalOrder(conn,o,`Reembolso de solicitud #${o.id}`,user.id);
      const updated=await conn.query('UPDATE orders SET status=$1,admin_note=$2,updated_at=NOW() WHERE id=$3 RETURNING id,status,admin_note',[b.status,String(b.adminNote||'').slice(0,500),id]); await conn.query('COMMIT'); return send(res,200,{order:updated.rows[0]});
    } catch(e){await conn.query('ROLLBACK');throw e;}finally{conn.release();}
  }
  return send(res,404,{error:'Ruta no encontrada.'});
}

const attempts=new Map();
const apiRateBuckets=new Map();
function rateLimited(req,res,pathName){
  if(!pathName.startsWith('/api/'))return false;
  const forwarded=process.env.NODE_ENV==='production'?(req.headers['x-forwarded-for']||'').split(',').at(-1).trim():'';
  const ip=forwarded||req.socket.remoteAddress||'unknown',now=Date.now(),windowMs=15*60*1000,windowStart=Math.floor(now/windowMs)*windowMs,limit=600;
  let bucket=apiRateBuckets.get(ip);if(!bucket||bucket.windowStart!==windowStart)bucket={windowStart,count:0};
  const reset=Math.max(1,Math.ceil((windowStart+windowMs-now)/1000));
  res.setHeader('RateLimit-Limit',String(limit));res.setHeader('RateLimit-Reset',String(reset));
  if(bucket.count>=limit){res.setHeader('RateLimit-Remaining','0');send(res,429,{error:'Demasiadas solicitudes. Espera y vuelve a intentar.'},{'retry-after':String(reset)});return true;}
  bucket.count++;apiRateBuckets.set(ip,bucket);res.setHeader('RateLimit-Remaining',String(limit-bucket.count));
  if(apiRateBuckets.size>5000)for(const [key,value] of apiRateBuckets)if(value.windowStart!==windowStart)apiRateBuckets.delete(key);
  return false;
}
const server=http.createServer(async(req,res)=>{
  res.setHeader('x-frame-options','DENY'); res.setHeader('referrer-policy','strict-origin-when-cross-origin'); res.setHeader('content-security-policy',"default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; font-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'");
  const pathName=new URL(req.url,`http://${req.headers.host||'localhost'}`).pathname;
  if(rateLimited(req,res,pathName))return;
  if(req.method==='POST'&&['/api/auth/login','/api/auth/register'].includes(pathName)){
    const forwarded=process.env.NODE_ENV==='production'?(req.headers['x-forwarded-for']||'').split(',').at(-1).trim():'';
    const ip=forwarded||req.socket.remoteAddress||'unknown',now=Date.now(),prior=attempts.get(ip)||[];const recent=prior.filter(t=>now-t<15*60*1000);
    if(recent.length>=12)return send(res,429,{error:'Demasiados intentos. Espera 15 minutos y vuelve a intentar.'},{'retry-after':'900'});
    recent.push(now);attempts.set(ip,recent);if(attempts.size>5000)for(const [key,values] of attempts)if(!values.some(t=>now-t<15*60*1000))attempts.delete(key);
  }
  try { if(req.method==='POST'||req.method==='PATCH') { const ct=req.headers['content-type']||''; if(!ct.includes('application/json')) return send(res,415,{error:'Se requiere JSON.'}); }
    await route(req,res);
  } catch(e) { if(e instanceof SyntaxError)return send(res,400,{error:'El cuerpo JSON no es válido.'}); console.error(e); if(!res.headersSent) send(res,e.status||500,{error:e.status?e.message:'Ocurrió un error interno.'}); else res.destroy(); }
});
init().then(()=>{server.listen(PORT,'0.0.0.0',()=>console.log(`Portal listo en el puerto ${PORT}`));resumePendingDocmxOrders().catch(e=>console.warn('No se pudo reanudar la cola DocMX',{code:e.code||'unknown'}));}).catch(e=>{console.error('No se pudo iniciar el portal:',e);process.exit(1);});

