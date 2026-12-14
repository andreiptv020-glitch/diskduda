const express = require('express');
const crypto = require('crypto');
const { Pool } = require('pg');

const app = express();
app.use(express.json());
const pool = new Pool({ connectionString: process.env.DATABASE_URL });
const MP = 'https://api.mercadopago.com';
const h = fn => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

function admin(req, res, next) {
  if (!process.env.ADMIN_TOKEN || req.get('x-admin-token') !== process.env.ADMIN_TOKEN) {
    return res.status(401).json({ error: 'unauthorized' });
  }
  next();
}

function mapStatus(p) {
  if (p.status === 'approved') return 'aprovado';
  if (p.status === 'rejected') return 'recusado';
  if (p.status === 'cancelled') return 'cancelado';
  if (p.status === 'refunded' || p.status === 'charged_back') return 'reembolsado';
  if (p.date_of_expiration && new Date(p.date_of_expiration) < new Date()) return 'expirado';
  return 'aguardando_pagamento';
}

app.get('/categories', h(async (req, res) => {
  const r = await pool.query('SELECT * FROM categories WHERE active ORDER BY name');
  res.json(r.rows);
}));

app.post('/admin/categories', admin, h(async (req, res) => {
  const r = await pool.query('INSERT INTO categories(name) VALUES($1) RETURNING *', [req.body.name]);
  res.status(201).json(r.rows[0]);
}));

app.get('/products', h(async (req, res) => {
  const r = await pool.query('SELECT * FROM products WHERE active ORDER BY name');
  res.json(r.rows);
}));

app.post('/admin/products', admin, h(async (req, res) => {
  const b = req.body;
  if (!b.name || !Number.isInteger(b.price_cents) || b.price_cents <= 0) return res.status(400).json({ error: 'invalid_product' });
  const r = await pool.query(
    'INSERT INTO products(category_id,name,description,image_url,price_cents,promo_price_cents,stock) VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING *',
    [b.category_id || null, b.name, b.description || null, b.image_url || null, b.price_cents, b.promo_price_cents || null, b.stock || 0]
  );
  res.status(201).json(r.rows[0]);
}));

app.put('/admin/products/:id', admin, h(async (req, res) => {
  const b = req.body;
  const r = await pool.query(
    'UPDATE products SET category_id=$1,name=$2,description=$3,image_url=$4,price_cents=$5,promo_price_cents=$6,stock=$7,updated_at=now() WHERE id=$8 RETURNING *',
    [b.category_id || null, b.name, b.description || null, b.image_url || null, b.price_cents, b.promo_price_cents || null, b.stock || 0, req.params.id]
  );
  if (!r.rows[0]) return res.status(404).json({ error: 'not_found' });
  res.json(r.rows[0]);
}));

app.delete('/admin/products/:id', admin, h(async (req, res) => {
  await pool.query('UPDATE products SET active=FALSE,updated_at=now() WHERE id=$1', [req.params.id]);
  res.status(204).end();
}));

async function createPreference(order, method) {
  const excluded = method === 'pix'
    ? [{ id: 'credit_card' }, { id: 'debit_card' }, { id: 'ticket' }, { id: 'atm' }]
    : [{ id: 'bank_transfer' }, { id: 'ticket' }, { id: 'atm' }];
  const response = await fetch(MP + '/checkout/preferences', {
    method: 'POST',
    headers: {
      Authorization: 'Bearer ' + process.env.MERCADO_PAGO_ACCESS_TOKEN,
      'Content-Type': 'application/json',
      'X-Idempotency-Key': 'diskduda-order-' + order.id
    },
    body: JSON.stringify({
      items: [{ title: 'Pedido DiskDuda ' + order.id, quantity: 1, currency_id: 'BRL', unit_price: order.total_cents / 100 }],
      external_reference: String(order.id),
      notification_url: process.env.PUBLIC_BASE_URL + '/webhooks/mercadopago',
      payer: order.customer_email ? { email: order.customer_email } : undefined,
      payment_methods: { excluded_payment_types: excluded }
    })
  });
  if (!response.ok) throw new Error('mercado_pago_preference_failed');
  const data = await response.json();
  return data.init_point || data.sandbox_init_point;
}

app.post('/orders', h(async (req, res) => {
  const { customer_name, customer_email, payment_method, items } = req.body;
  if (!customer_name || !['pix', 'cartao', 'dinheiro'].includes(payment_method) || !Array.isArray(items) || !items.length) {
    return res.status(400).json({ error: 'invalid_order' });
  }
  const client = await pool.connect();
  let order;
  try {
    await client.query('BEGIN');
    let total = 0;
    const lines = [];
    for (const item of items) {
      if (!Number.isInteger(item.quantity) || item.quantity <= 0) throw new Error('invalid_quantity');
      const r = await client.query('SELECT * FROM products WHERE id=$1 AND active FOR UPDATE', [item.product_id]);
      const product = r.rows[0];
      if (!product) throw new Error('product_not_found');
      if (product.stock < item.quantity) throw new Error('insufficient_stock');
      const unit = product.promo_price_cents && product.promo_price_cents < product.price_cents ? product.promo_price_cents : product.price_cents;
      total += unit * item.quantity;
      lines.push({ product_id: product.id, quantity: item.quantity, unit });
    }
    const created = await client.query(
      'INSERT INTO orders(customer_name,customer_email,total_cents) VALUES($1,$2,$3) RETURNING *',
      [customer_name, customer_email || null, total]
    );
    order = created.rows[0];
    for (const line of lines) {
      await client.query('INSERT INTO order_items(order_id,product_id,quantity,unit_price_cents) VALUES($1,$2,$3,$4)', [order.id, line.product_id, line.quantity, line.unit]);
    }
    await client.query(
      'INSERT INTO payments(order_id,provider,method,status,amount_cents) VALUES($1,$2,$3,$4,$5)',
      [order.id, payment_method === 'dinheiro' ? 'dinheiro' : 'mercadopago', payment_method, 'aguardando_pagamento', total]
    );
    await client.query('COMMIT');
  } catch (e) {
    await client.query('ROLLBACK');
    return res.status(400).json({ error: e.message });
  } finally { client.release(); }

  if (payment_method === 'dinheiro') return res.status(201).json({ order_id: order.id, payment_status: 'aguardando_pagamento' });
  try {
    const checkout_url = await createPreference(order, payment_method);
    return res.status(201).json({ order_id: order.id, payment_status: 'aguardando_pagamento', checkout_url });
  } catch (e) {
    return res.status(502).json({ order_id: order.id, payment_status: 'aguardando_pagamento', error: 'payment_provider_unavailable_retry_later' });
  }
}));

app.post('/orders/:id/payment', h(async (req, res) => {
  const r = await pool.query('SELECT o.*,p.method FROM orders o JOIN payments p ON p.order_id=o.id WHERE o.id=$1 ORDER BY p.id DESC LIMIT 1', [req.params.id]);
  const order = r.rows[0];
  if (!order) return res.status(404).json({ error: 'not_found' });
  if (order.payment_status === 'aprovado') return res.json({ order_id: order.id, payment_status: 'aprovado' });
  if (order.method === 'dinheiro') return res.status(400).json({ error: 'cash_payment' });
  const checkout_url = await createPreference(order, order.method);
  res.json({ order_id: order.id, payment_status: order.payment_status, checkout_url });
}));

function validSignature(req, dataId) {
  const secret = process.env.MERCADO_PAGO_WEBHOOK_SECRET;
  if (!secret) return false;
  const signature = req.get('x-signature') || '';
  const requestId = req.get('x-request-id') || '';
  const parts = Object.fromEntries(signature.split(',').map(part => part.trim().split('=')));
  if (!parts.ts || !parts.v1) return false;
  const manifest = 'id:' + String(dataId).toLowerCase() + ';request-id:' + requestId + ';ts:' + parts.ts + ';';
  const expected = crypto.createHmac('sha256', secret).update(manifest).digest('hex');
  return expected.length === parts.v1.length && crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(parts.v1));
}

app.post('/webhooks/mercadopago', h(async (req, res) => {
  const dataId = (req.body.data && req.body.data.id) || req.query['data.id'];
  const type = req.body.type || req.query.type;
  if (type !== 'payment' || !dataId) return res.status(200).json({ received: true });
  if (!validSignature(req, dataId)) return res.status(401).json({ error: 'invalid_signature' });

  const response = await fetch(MP + '/v1/payments/' + encodeURIComponent(dataId), {
    headers: { Authorization: 'Bearer ' + process.env.MERCADO_PAGO_ACCESS_TOKEN }
  });
  if (!response.ok) return res.status(502).json({ error: 'payment_lookup_failed' });
  const payment = await response.json();
  const orderId = Number(payment.external_reference);
  if (!orderId) return res.status(200).json({ received: true, ignored: 'missing_external_reference' });
  const status = mapStatus(payment);
  const method = payment.payment_type_id === 'bank_transfer' ? 'pix' : 'cartao';
  const amount = Math.round(Number(payment.transaction_amount) * 100);
  const eventKey = payment.id + ':' + payment.status + ':' + (payment.date_last_updated || '');

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const event = await client.query(
      'INSERT INTO webhook_events(provider,event_key,payload) VALUES($1,$2,$3) ON CONFLICT(provider,event_key) DO NOTHING RETURNING id',
      ['mercadopago', eventKey, req.body]
    );
    if (!event.rows[0]) { await client.query('COMMIT'); return res.status(200).json({ received: true, duplicate: true }); }
    const orderResult = await client.query('SELECT * FROM orders WHERE id=$1 FOR UPDATE', [orderId]);
    const order = orderResult.rows[0];
    if (!order) { await client.query('COMMIT'); return res.status(200).json({ received: true, ignored: 'order_not_found' }); }
    if (amount !== order.total_cents) throw new Error('amount_mismatch');

    const existing = await client.query(
      'SELECT * FROM payments WHERE provider_payment_id=$1 OR (order_id=$2 AND provider=$3) ORDER BY (provider_payment_id IS NOT NULL) DESC,id DESC LIMIT 1 FOR UPDATE',
      [String(payment.id), orderId, 'mercadopago']
    );
    if (existing.rows[0]) {
      await client.query('UPDATE payments SET provider_payment_id=$1,method=$2,status=$3,amount_cents=$4,raw=$5,updated_at=now() WHERE id=$6', [String(payment.id), method, status, amount, payment, existing.rows[0].id]);
    } else {
      await client.query('INSERT INTO payments(order_id,provider,provider_payment_id,method,status,amount_cents,raw) VALUES($1,$2,$3,$4,$5,$6,$7)', [orderId, 'mercadopago', String(payment.id), method, status, amount, payment]);
    }

    if (status === 'aprovado' && !order.stock_deducted) {
      await client.query('UPDATE products p SET stock=stock-i.quantity,updated_at=now() FROM order_items i WHERE i.order_id=$1 AND i.product_id=p.id', [orderId]);
      await client.query('UPDATE orders SET stock_deducted=TRUE WHERE id=$1', [orderId]);
    }
    if (['cancelado', 'reembolsado'].includes(status) && order.stock_deducted) {
      await client.query('UPDATE products p SET stock=stock+i.quantity,updated_at=now() FROM order_items i WHERE i.order_id=$1 AND i.product_id=p.id', [orderId]);
      await client.query('UPDATE orders SET stock_deducted=FALSE WHERE id=$1', [orderId]);
    }
    await client.query('UPDATE orders SET payment_status=$1,updated_at=now() WHERE id=$2', [status, orderId]);
    await client.query('COMMIT');
    res.status(200).json({ received: true });
  } catch (e) {
    await client.query('ROLLBACK');
    res.status(500).json({ error: e.message });
  } finally { client.release(); }
}));

app.put('/admin/categories/:id', admin, h(async (req, res) => {
  const r = await pool.query('UPDATE categories SET name=$1 WHERE id=$2 RETURNING *', [req.body.name, req.params.id]);
  if (!r.rows[0]) return res.status(404).json({ error: 'not_found' });
  res.json(r.rows[0]);
}));

app.delete('/admin/categories/:id', admin, h(async (req, res) => {
  await pool.query('UPDATE products SET category_id=NULL,updated_at=now() WHERE category_id=$1', [req.params.id]);
  await pool.query('DELETE FROM categories WHERE id=$1', [req.params.id]);
  res.status(204).end();
}));

app.put('/admin/orders/:id/delivery', admin, h(async (req, res) => {
  const status = req.body.delivery_status;
  if (!['pendente','preparando','saiu_para_entrega','entregue','cancelado'].includes(status)) return res.status(400).json({ error: 'invalid_delivery_status' });
  const r = await pool.query('UPDATE orders SET delivery_status=$1,updated_at=now() WHERE id=$2 RETURNING *', [status, req.params.id]);
  if (!r.rows[0]) return res.status(404).json({ error: 'not_found' });
  res.json(r.rows[0]);
}));

app.put('/admin/orders/:id/payment-status', admin, h(async (req, res) => {
  const status = req.body.payment_status;
  if (!['aguardando_pagamento','aprovado','recusado','cancelado','expirado','reembolso_solicitado','reembolsado'].includes(status)) return res.status(400).json({ error: 'invalid_payment_status' });
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const r = await client.query('SELECT o.*,p.method FROM orders o LEFT JOIN payments p ON p.order_id=o.id WHERE o.id=$1 ORDER BY p.id DESC LIMIT 1 FOR UPDATE OF o', [req.params.id]);
    const order = r.rows[0];
    if (!order) { await client.query('ROLLBACK'); return res.status(404).json({ error: 'not_found' }); }
    if (order.method !== 'dinheiro' && ['aprovado','reembolsado'].includes(status)) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'payment_confirmation_only_by_webhook' }); }
    if (status === 'aprovado' && !order.stock_deducted) {
      await client.query('UPDATE products p SET stock=stock-i.quantity,updated_at=now() FROM order_items i WHERE i.order_id=$1 AND i.product_id=p.id', [order.id]);
      await client.query('UPDATE orders SET stock_deducted=TRUE WHERE id=$1', [order.id]);
    }
    if (['cancelado','reembolsado'].includes(status) && order.stock_deducted) {
      await client.query('UPDATE products p SET stock=stock+i.quantity,updated_at=now() FROM order_items i WHERE i.order_id=$1 AND i.product_id=p.id', [order.id]);
      await client.query('UPDATE orders SET stock_deducted=FALSE WHERE id=$1', [order.id]);
    }
    await client.query('UPDATE orders SET payment_status=$1,delivery_status=CASE WHEN $1=$$cancelado$$ THEN $$cancelado$$ ELSE delivery_status END,updated_at=now() WHERE id=$2', [status, order.id]);
    await client.query('UPDATE payments SET status=$1,updated_at=now() WHERE order_id=$2', [status, order.id]);
    await client.query('COMMIT');
    res.json({ ok: true });
  } catch (e) {
    await client.query('ROLLBACK');
    throw e;
  } finally { client.release(); }
}));

const transactionQuery = `SELECT o.id AS order_number,o.customer_name,o.total_cents,p.method,p.provider_payment_id AS transaction_id,p.status AS payment_status,o.delivery_status,p.created_at FROM payments p JOIN orders o ON o.id=p.order_id`;

app.get('/admin/transactions', admin, h(async (req, res) => {
  const r = await pool.query(transactionQuery + ' ORDER BY p.created_at DESC LIMIT 200');
  res.json(r.rows);
}));

app.get('/admin/financial-report', admin, h(async (req, res) => {
  const from = req.query.from || new Date().toISOString().slice(0, 8) + '01';
  const to = req.query.to || new Date().toISOString().slice(0, 10);
  const rows = await pool.query(transactionQuery + ' WHERE p.created_at >= $1::date AND p.created_at < ($2::date + INTERVAL \'1 day\') ORDER BY p.created_at DESC', [from, to]);
  if (req.query.format === 'csv') {
    const header = 'pedido,cliente,total_centavos,forma,transacao,status_pagamento,status_entrega,data_hora';
    const lines = rows.rows.map(r => [r.order_number, '\"' + String(r.customer_name).replace(/"/g, '\"\"') + '\"', r.total_cents, r.method, r.transaction_id || '', r.payment_status, r.delivery_status, r.created_at.toISOString()].join(','));
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename=relatorio-diskduda.csv');
    return res.send([header].concat(lines).join('\n'));
  }
  const summary = await pool.query(`SELECT
    COALESCE(SUM(amount_cents) FILTER (WHERE status='aprovado' AND created_at::date=CURRENT_DATE),0) AS sales_today_cents,
    COALESCE(SUM(amount_cents) FILTER (WHERE status='aprovado' AND date_trunc('month',created_at)=date_trunc('month',now())),0) AS sales_month_cents,
    COALESCE(SUM(amount_cents) FILTER (WHERE status='aprovado' AND method='pix' AND created_at >= $1::date AND created_at < ($2::date + INTERVAL '1 day')),0) AS pix_cents,
    COALESCE(SUM(amount_cents) FILTER (WHERE status='aprovado' AND method='cartao' AND created_at >= $1::date AND created_at < ($2::date + INTERVAL '1 day')),0) AS card_cents,
    COALESCE(SUM(amount_cents) FILTER (WHERE status='aprovado' AND method='dinheiro' AND created_at >= $1::date AND created_at < ($2::date + INTERVAL '1 day')),0) AS cash_cents,
    COUNT(*) FILTER (WHERE status='aguardando_pagamento') AS pending_count,
    COUNT(*) FILTER (WHERE status='cancelado' AND created_at >= $1::date AND created_at < ($2::date + INTERVAL '1 day')) AS cancelled_count
    FROM payments`, [from, to]);
  res.json({ from, to, summary: summary.rows[0], transactions: rows.rows });
}));

app.use((err, req, res, next) => res.status(500).json({ error: 'internal_error' }));
app.listen(process.env.PORT || 3000, () => console.log('DiskDuda API online'));
