/* flò checkout worker (Cloudflare Workers)
 *
 *   POST /checkout   bag items -> Stripe Checkout Session -> { url }
 *   POST /discount  check one promotion code against Stripe and quote the order (prices still come from the catalog)
 *   POST /webhook    Stripe "checkout.session.completed" -> Printify order
 *   POST /subscribe  email sign-up (saved in the SUBSCRIBERS KV namespace and added to the Brevo email list
 *                    for promotions) -> a personal one-time code for WELCOME_PERCENT off a first order,
 *                    created in Stripe
 *   POST /rewards    looks up a shopper's loyalty points and any unredeemed reward code, by email
 *   POST /chat       answers shopper questions with Gemini, grounded only in FLO_FACTS below
 *   POST /auth/request  emails a one-time sign-in link (our own, via Brevo - no third-party auth vendor)
 *   POST /auth/verify   exchanges that link's token for a session token
 *   POST /auth/signout  invalidates a session token
 *   POST /orders     a signed-in shopper's past orders, by session token
 *
 * Prices always come from the published products.json, never from the browser,
 * so nobody can edit the bag in devtools and pay $1 for a hoodie.
 */

const STRIPE = "https://api.stripe.com/v1";
import VARIANTS from "../printify-variants.json";

const PRINTIFY = "https://api.printify.com/v1";
const slug = s => s.toLowerCase().replace(/[^a-z0-9]+/g, "-");

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const cors = corsHeaders(request, env);

    if (request.method === "OPTIONS") return new Response(null, { headers: cors });
    try {
      if (request.method === "POST" && url.pathname === "/checkout") return await checkout(request, env, cors);
      if (request.method === "POST" && url.pathname === "/discount") return await discount(request, env, cors);
      if (request.method === "POST" && url.pathname === "/webhook") return await webhook(request, env);
      if (request.method === "POST" && url.pathname === "/subscribe") return await subscribe(request, env, cors);
      if (request.method === "POST" && url.pathname === "/rewards") return await rewards(request, env, cors);
      if (request.method === "POST" && url.pathname === "/contact") return await contact(request, env, cors);
      if (request.method === "POST" && url.pathname === "/chat") return await chat(request, env, cors);
      if (request.method === "POST" && url.pathname === "/orders") return await orders(request, env, cors);
      if (request.method === "POST" && url.pathname === "/auth/request") return await authRequest(request, env, cors);
      if (request.method === "POST" && url.pathname === "/auth/verify") return await authVerify(request, env, cors);
      if (request.method === "POST" && url.pathname === "/auth/signout") return await authSignOut(request, env, cors);
      return json({ ok: true, service: "flo-checkout" }, 200, cors);
    } catch (err) {
      console.error(err);
      return json({ error: "Server error" }, 500, cors);
    }
  }
};

/* ---------- Checkout ---------- */

async function checkout(request, env, cors) {
  const body = await request.json().catch(() => ({}));
  const bag = await bagLines(env, body.items);
  if (bag.error) return json({ error: bag.error }, bag.status, cors);
  const { catalog, lines } = bag;

  // in whole cents, so prices like $44.99 add up exactly (the free-shipping check depends on it)
  const subtotalCents = merchandiseCents(lines);
  // Free shipping is on the pre-discount goods total. Stripe's percent-off coupon discounts the
  // line items only; the shipping amount below is what Checkout actually charges.
  const shipCents = shippingCents(catalog, subtotalCents);
  const currency = catalog.currency || "usd";
  const code = typeof body.code === "string" ? body.code.trim() : "";
  let promo = null;
  if (code) {
    promo = await findPromotionCode(env, code);
    const problem = promoProblem(promo, subtotalCents, env);
    if (problem || discountCents(lines, couponOf(promo)) == null) return json({ error: problem || "That code isn't valid." }, 400, cors);
  }

  const form = new URLSearchParams();
  form.set("mode", "payment");
  form.set("success_url", `${env.SITE_URL}/success.html?session_id={CHECKOUT_SESSION_ID}`);
  form.set("cancel_url", `${env.SITE_URL}/checkout.html`);
  // Stripe rejects discounts and allow_promotion_codes on the same session. One code either way.
  if (promo) form.set("discounts[0][promotion_code]", promo.id);
  else form.set("allow_promotion_codes", "true");
  // a Stripe customer and an invoice for every order, so customers can sign in to Stripe's customer portal
  // (the "My orders" link) and see past orders and receipts
  form.set("customer_creation", "always");
  form.set("invoice_creation[enabled]", "true");
  if (typeof body.email === "string" && /^[^@\s]+@[^@\s]+$/.test(body.email)) form.set("customer_email", body.email);
  form.set("phone_number_collection[enabled]", "true");
  form.set("billing_address_collection", "auto");
  (env.SHIP_COUNTRIES || "US").split(",").forEach((c, i) =>
    form.set(`shipping_address_collection[allowed_countries][${i}]`, c.trim()));

  form.set("shipping_options[0][shipping_rate_data][type]", "fixed_amount");
  form.set("shipping_options[0][shipping_rate_data][display_name]", shipCents ? "Standard shipping" : "Free shipping");
  form.set("shipping_options[0][shipping_rate_data][fixed_amount][amount]", String(shipCents));
  form.set("shipping_options[0][shipping_rate_data][fixed_amount][currency]", currency);

  lines.forEach((l, i) => {
    const p = `line_items[${i}]`;
    form.set(`${p}[quantity]`, String(l.qty));
    form.set(`${p}[price_data][currency]`, currency);
    form.set(`${p}[price_data][unit_amount]`, String(Math.round(unitPrice(l) * 100)));
    form.set(`${p}[price_data][product_data][name]`, `${l.product.name}, ${l.color.name} / ${l.size}`);
    form.set(`${p}[price_data][product_data][metadata][sku]`, l.sku);
  });

  let res;
  try {
    res = await stripe(env, "/checkout/sessions", { method: "POST", body: form });
  } catch (err) {
    const message = String(err && err.message || "");
    if (code && /promotion code|coupon|discount|first[_ ]time|prior transactions|redeem/i.test(message)) {
      return json({ error: /first[_ ]time|prior transactions/i.test(message)
        ? "That welcome code is for a first order only."
        : "That code can't be used on this order." }, 400, cors);
    }
    throw err;
  }
  if (!res.url) return json({ error: "Could not start checkout." }, 502, cors);
  return json({ url: res.url }, 200, cors);
}

// "sizePrices": { "2XL": 60 } in products.json overrides the price for that size
const unitPrice = l => (l.product.sizePrices && l.size in l.product.sizePrices ? l.product.sizePrices[l.size] : l.product.price);

function resolveSku(catalog, sku) {
  if (typeof sku !== "string") return null;
  const [id, colorSlug, sizeSlug] = sku.split("_");
  const product = catalog.products.find(p => p.id === id);
  if (!product || product.hidden || product.flag) return null; // hidden and concept pieces can't be bought
  const color = product.colors.find(c => slug(c.name) === colorSlug);
  const size = (color && color.sizes || product.sizes).find(s => slug(s) === sizeSlug);
  if (!color || !size) return null;
  return { sku, product, color, size };
}

// Prices always come from the published catalog. The browser never supplies a total.
async function bagLines(env, items) {
  if (!Array.isArray(items) || !items.length || items.length > 30) return { error: "Your bag is empty.", status: 400 };
  const catalog = await (await fetch(env.CATALOG_URL, { cf: { cacheTtl: 60 } })).json();
  const lines = [];
  for (const { sku, qty } of items) {
    const line = resolveSku(catalog, sku);
    const q = Number(qty);
    if (!line || !Number.isInteger(q) || q < 1 || q > 20) return { error: "An item in your bag is no longer available.", status: 400 };
    lines.push({ ...line, qty: q });
  }
  return { catalog, lines };
}

const merchandiseCents = lines => lines.reduce((s, l) => s + Math.round(unitPrice(l) * 100) * l.qty, 0);

// Pre-discount goods total, matching the bag and the amount Checkout is charged for shipping.
function shippingCents(catalog, subtotalCents) {
  const { flatRate, freeOver } = catalog.shipping;
  return subtotalCents >= Math.round(freeOver * 100) ? 0 : Math.round(flatRate * 100);
}

// Percent-off is rounded per line item, the way Stripe invoices a Checkout Session.
function discountCents(lines, coupon) {
  if (!coupon) return null;
  if (coupon.percent_off != null && coupon.percent_off !== "") {
    const pct = Number(coupon.percent_off);
    if (!(pct > 0)) return null;
    return lines.reduce((s, l) => s + Math.round(Math.round(unitPrice(l) * 100) * l.qty * pct / 100), 0);
  }
  if (coupon.amount_off != null) return Math.min(Number(coupon.amount_off), merchandiseCents(lines));
  return null;
}

function couponOf(promo) {
  if (promo.coupon && typeof promo.coupon === "object") return promo.coupon;
  if (promo.promotion && promo.promotion.coupon && typeof promo.promotion.coupon === "object") return promo.promotion.coupon;
  return null;
}

async function findPromotionCode(env, raw) {
  const code = String(raw || "").trim();
  if (!code || code.length > 40 || !env.STRIPE_SECRET_KEY) return null;
  const list = await stripe(env, `/promotion_codes?code=${encodeURIComponent(code)}&limit=1&expand[]=data.coupon`, { method: "GET" });
  const promo = list.data && list.data[0];
  if (!promo) return null;
  if (!couponOf(promo)) {
    const id = typeof promo.coupon === "string" ? promo.coupon : promo.promotion && promo.promotion.coupon;
    if (typeof id === "string") promo.coupon = await stripe(env, `/coupons/${id}`, { method: "GET" });
  }
  return promo;
}

function welcomePercent(env) {
  return Number(env.WELCOME_PERCENT || 15);
}

function couponIdOf(promo) {
  const coupon = couponOf(promo);
  if (coupon && coupon.id) return coupon.id;
  if (typeof promo.coupon === "string") return promo.coupon;
  if (promo.promotion && typeof promo.promotion.coupon === "string") return promo.promotion.coupon;
  return null;
}

function promoProblem(promo, subtotalCents, env) {
  if (!promo) return "That code isn't valid.";
  const now = Math.floor(Date.now() / 1000);
  if (promo.max_redemptions != null && promo.times_redeemed >= promo.max_redemptions) return "That code has already been used.";
  if (promo.expires_at && promo.expires_at <= now) return "That code has expired.";
  if (!promo.active) return "That code isn't valid.";
  const coupon = couponOf(promo);
  if (!coupon || coupon.valid === false) return "That code isn't valid.";
  if (coupon.redeem_by && coupon.redeem_by <= now) return "That code has expired.";
  const couponId = couponIdOf(promo);
  const welcome = (typeof couponId === "string" && couponId.startsWith("flo-welcome-")) || /^WELCOME-/i.test(promo.code || "");
  if (welcome && coupon.percent_off != null && Number(coupon.percent_off) !== welcomePercent(env)) {
    return `This welcome code is out of date. Sign in on the account page for your current ${welcomePercent(env)}% off code.`;
  }
  if (coupon.amount_off != null && coupon.currency && coupon.currency !== "usd") return "That code isn't valid.";
  const min = promo.restrictions && promo.restrictions.minimum_amount;
  const minCur = promo.restrictions && promo.restrictions.minimum_amount_currency;
  if (min && (!minCur || minCur === "usd") && subtotalCents < min) {
    return `That code needs an order of at least $${(min / 100).toFixed(2)}.`;
  }
  return null;
}

function quote(lines, catalog, promo) {
  const subtotalCents = merchandiseCents(lines);
  const off = discountCents(lines, couponOf(promo));
  const ship = shippingCents(catalog, subtotalCents);
  const coupon = couponOf(promo);
  return {
    code: promo.code,
    percent: coupon.percent_off != null && coupon.percent_off !== "" ? Number(coupon.percent_off) : null,
    off: off / 100,
    subtotal: subtotalCents / 100,
    ship: ship / 100,
    total: (subtotalCents - off + ship) / 100
  };
}

// One code, checked in Stripe. The page shows this quote; checkout looks the code up again and never uses these numbers.
async function discount(request, env, cors) {
  if (await ipLimited(env, request, "discountrl", 40, 3600)) {
    return json({ error: "Too many code checks. Please try again in an hour." }, 429, cors);
  }
  const body = await request.json().catch(() => ({}));
  const bag = await bagLines(env, body.items);
  if (bag.error) return json({ error: bag.error }, bag.status, cors);
  const subtotalCents = merchandiseCents(bag.lines);
  const promo = await findPromotionCode(env, body.code);
  const problem = promoProblem(promo, subtotalCents, env);
  if (problem) return json({ error: problem }, 400, cors);
  if (discountCents(bag.lines, couponOf(promo)) == null) return json({ error: "That code isn't valid." }, 400, cors);
  return json({ ok: true, ...quote(bag.lines, bag.catalog, promo) }, 200, cors);
}

/* ---------- Webhook -> Printify ---------- */

async function webhook(request, env) {
  const body = await request.text();
  const ok = await verifyStripeSignature(body, request.headers.get("stripe-signature"), env.STRIPE_WEBHOOK_SECRET);
  if (!ok) return new Response("Bad signature", { status: 400 });

  const event = JSON.parse(body);
  if (event.type !== "checkout.session.completed") return new Response("ignored");

  const session = event.data.object;
  // "paid" is a normal charge. "no_payment_required" is a 100%-off Checkout Session:
  // Stripe completes it with no PaymentIntent and amount_total 0, and it still has to be fulfilled.
  if (session.payment_status !== "paid" && session.payment_status !== "no_payment_required") {
    return new Response("not paid");
  }

  // Stripe retries webhooks, so remember the Printify order and skip repeats.
  // A paid session stores that id on the PaymentIntent. A free session has none
  // (payment_intent is null), so the id is stored on the Checkout Session instead.
  const payment = session.payment_intent ? await stripe(env, `/payment_intents/${session.payment_intent}`, { method: "GET" }) : null;
  if (payment && payment.metadata && payment.metadata.printify_order) return new Response("already sent");
  if (!session.payment_intent) {
    const fresh = await stripe(env, `/checkout/sessions/${session.id}`, { method: "GET" });
    if (fresh.metadata && fresh.metadata.printify_order) return new Response("already sent");
  }

  const items = await stripe(env,
    `/checkout/sessions/${session.id}/line_items?limit=100&expand[]=data.price.product`, { method: "GET" });

  const ship = (session.collected_information && session.collected_information.shipping_details) || session.shipping_details;
  const cust = session.customer_details || {};
  const addr = ship.address;
  const [first, ...rest] = (ship.name || cust.name || "").trim().split(/\s+/);

  // Each site SKU (productid_colour_size) must match a variant's SKU in Printify, or be listed in
  // the PRINTIFY_VARIANTS secret as { "sku": { "product_id": "...", "variant_id": 12345 } }
  // printify-variants.json is generated by flo-designs/link_printify.py; the secret can override entries
  const variantMap = { ...VARIANTS, ...(env.PRINTIFY_VARIANTS ? JSON.parse(env.PRINTIFY_VARIANTS) : {}) };
  const order = {
    external_id: String(session.payment_intent || session.id), // session id when payment_intent is null
    label: `Stripe ${session.id.slice(-8)}`,
    shipping_method: 1, // standard
    send_shipping_notification: true,
    address_to: {
      first_name: first || "Customer",
      last_name: rest.join(" ") || ".",
      email: cust.email,
      phone: cust.phone || undefined,
      country: addr.country,
      region: addr.state || "",
      address1: addr.line1,
      address2: addr.line2 || "",
      city: addr.city,
      zip: addr.postal_code
    },
    line_items: items.data.map(li => {
      const sku = li.price.product.metadata.sku;
      const mapped = variantMap[sku];
      return mapped
        ? { product_id: mapped.product_id, variant_id: Number(mapped.variant_id), quantity: li.quantity }
        : { sku, quantity: li.quantity };
    })
  };

  const headers = { Authorization: `Bearer ${env.PRINTIFY_TOKEN}`, "Content-Type": "application/json", "User-Agent": "flo-checkout" };
  const shop = env.PRINTIFY_SHOP_ID;
  const res = await fetch(`${PRINTIFY}/shops/${shop}/orders.json`, { method: "POST", headers, body: JSON.stringify(order) });
  const created = await res.json().catch(() => ({}));
  if (!res.ok || !created.id) {
    // Printify rejects a second order with the same external_id (409, code 8503).
    // A free checkout's external_id is the session id, so a repeat webhook hits this
    // once that order exists. Acknowledge it, or Stripe retries until it disables the endpoint.
    const duplicate = res.status === 409 && (Number(created.code) === 8503 || (created.order && created.order.id));
    if (duplicate) {
      console.error("Printify order already exists", (created.order && created.order.id) || created.code);
      return new Response("already sent");
    }
    console.error("Printify order failed", res.status, JSON.stringify(created));
    return new Response("Printify error", { status: 500 }); // Stripe will retry
  }

  // Bookkeeping only. If it fails, don't return an error: Stripe would retry, Printify would answer
  // "already exists", and the shopper's points below would never be added.
  const stamp = new URLSearchParams({ "metadata[printify_order]": created.id });
  try {
    if (payment) {
      await stripe(env, `/payment_intents/${payment.id}`, { method: "POST", body: stamp });
    } else {
      // Checkout Session metadata updates need Stripe API 2024-09-30 or later (added then).
      // Every other Stripe call stays on this worker's pinned version.
      await stripe(env, `/checkout/sessions/${session.id}`, {
        method: "POST", body: stamp, headers: { "Stripe-Version": "2024-09-30" }
      });
    }
  } catch (err) {
    console.error("Stamping Printify order id on Stripe failed", created.id, err);
  }

  // 1 point per dollar actually paid for goods (amount_total is post-discount, and excludes shipping,
  // which is billed separately from line_items in Stripe Checkout). A 100%-off order is 0
  // (or a missing amount_total) and earns nothing, and does not send a reward email.
  const dollars = Math.floor(items.data.reduce((s, li) => s + (Number(li.amount_total) || 0), 0) / 100);
  if (cust.email) await awardPoints(env, cust.email, dollars);

  // Printify holds new orders until they're sent to production. Leave that to a person while testing.
  if (env.PRINTIFY_AUTO_SEND === "true") {
    const send = await fetch(`${PRINTIFY}/shops/${shop}/orders/${created.id}/send_to_production.json`, { method: "POST", headers });
    if (!send.ok) console.error("Printify send to production failed", send.status, await send.text());
  }
  return new Response("ok");
}

/* ---------- Sign-in (magic link, no password) ---------- */

// Our own magic-link flow instead of a third-party auth service: a one-time token emailed via
// Brevo (already set up and working), verified here, never exposing any other vendor's domain or
// branding to shoppers. Tokens and sessions both live in the SUBSCRIBERS KV namespace, prefixed
// so they never collide with the email sign-up records that namespace already stores.
async function authRequest(request, env, cors) {
  const { email } = await request.json().catch(() => ({}));
  if (typeof email !== "string" || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email) || email.length > 200) {
    return json({ error: "Please enter a valid email address." }, 400, cors);
  }
  if (!env.SUBSCRIBERS || !env.BREVO_API_KEY) return json({ error: "Sign-in isn't set up yet." }, 503, cors);
  // at most 10 sign-in emails per connection per hour (the per-address limit below stops one inbox being spammed)
  if (await ipLimited(env, request, "authip", 10, 3600)) return json({ ok: true }, 200, cors);
  const key = email.trim().toLowerCase();

  // One email per minute per address, so the form can't be used to spam an inbox. Still reports
  // success either way - never reveal whether a request was actually rate-limited or not.
  const rateKey = `authrate:${key}`;
  const limited = await env.SUBSCRIBERS.get(rateKey);
  if (!limited) {
    await env.SUBSCRIBERS.put(rateKey, "1", { expirationTtl: 60 });
    const token = randomToken();
    await env.SUBSCRIBERS.put(`authtoken:${token}`, JSON.stringify({ email: key }), { expirationTtl: 900 });
    const sent = await sendSignInEmail(env, key, token).catch(err => {
      console.error("Brevo sign-in email", err);
      return false;
    });
    if (!sent) {
      // Let them try again right away instead of being silently rate-limited for a minute
      await env.SUBSCRIBERS.delete(rateKey);
      await env.SUBSCRIBERS.delete(`authtoken:${token}`);
      return json({ ok: false, error: "email_failed" }, 502, cors);
    }
  }
  return json({ ok: true }, 200, cors);
}

async function authVerify(request, env, cors) {
  const { token } = await request.json().catch(() => ({}));
  if (typeof token !== "string" || !token || !env.SUBSCRIBERS) {
    return json({ error: "That sign-in link was invalid or expired. Request a fresh one." }, 401, cors);
  }
  const tokenKey = `authtoken:${token}`;
  const raw = await env.SUBSCRIBERS.get(tokenKey);
  if (!raw) return json({ error: "That sign-in link was invalid or expired. Request a fresh one." }, 401, cors);
  await env.SUBSCRIBERS.delete(tokenKey);   // single use
  let email;
  try { email = JSON.parse(raw).email; } catch { email = null; }
  if (!email) return json({ error: "That sign-in link was invalid or expired. Request a fresh one." }, 401, cors);

  const sessionToken = randomToken();
  await env.SUBSCRIBERS.put(`session:${sessionToken}`, JSON.stringify({ email }), { expirationTtl: 60 * 86400 });
  return json({ ok: true, sessionToken, email }, 200, cors);
}

async function authSignOut(request, env, cors) {
  const { sessionToken } = await request.json().catch(() => ({}));
  if (typeof sessionToken === "string" && sessionToken && env.SUBSCRIBERS) {
    await env.SUBSCRIBERS.delete(`session:${sessionToken}`);
  }
  return json({ ok: true }, 200, cors);
}

// Looks up who a session token belongs to, or null if it's missing, expired, or was never issued -
// callers treat null as "not signed in", never trusting a client-supplied email directly.
async function sessionEmail(env, sessionToken) {
  if (typeof sessionToken !== "string" || !sessionToken || !env.SUBSCRIBERS) return null;
  const raw = await env.SUBSCRIBERS.get(`session:${sessionToken}`);
  if (!raw) return null;
  try { return JSON.parse(raw).email || null; } catch { return null; }
}

function randomToken() {
  return [...crypto.getRandomValues(new Uint8Array(32))].map(b => b.toString(16).padStart(2, "0")).join("");
}

async function sendSignInEmail(env, email, token) {
  const link = `${env.SITE_URL}/account.html?token=${token}`;
  const html = `<!doctype html><html><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1.0"><title>Sign in to flò</title></head>
<body style="margin:0;padding:0;background-color:#faf8f4;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Helvetica,Arial,sans-serif;color:#161513;">
<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background-color:#faf8f4;margin:0;padding:32px 16px;"><tr><td align="center">
<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:480px;background:#ffffff;border:1px solid #e2ddd4;border-radius:12px;overflow:hidden;">
<tr><td style="padding:32px 32px 16px 32px;text-align:center;"><div style="display:inline-block;background:#161513;color:#ffffff;font-size:28px;font-style:italic;font-family:Georgia,serif;padding:16px 28px;border-radius:8px;">flò</div></td></tr>
<tr><td style="padding:16px 32px 0 32px;text-align:center;"><h1 style="margin:0;font-size:22px;line-height:1.3;font-weight:600;color:#161513;">Sign in to flò</h1></td></tr>
<tr><td style="padding:12px 32px 0 32px;text-align:center;"><p style="margin:0;font-size:14px;line-height:1.7;color:#45423d;">Use the button below to sign in, no password needed.</p></td></tr>
<tr><td style="padding:24px 32px 8px 32px;text-align:center;"><a href="${link}" style="display:inline-block;background:#161513;color:#faf8f4;text-decoration:none;font-size:14px;font-weight:600;line-height:1;padding:14px 28px;border-radius:999px;">Sign in</a></td></tr>
<tr><td style="padding:12px 32px 0 32px;text-align:center;"><p style="margin:0;font-size:12px;line-height:1.7;color:#86817a;">This link only works once, and expires in 15 minutes. If it's expired, just request a fresh one.</p></td></tr>
<tr><td style="padding:24px 32px 0 32px;"><div style="height:1px;background:#e2ddd4;"></div></td></tr>
<tr><td style="padding:20px 32px 0 32px;"><p style="margin:0;font-size:12px;line-height:1.7;color:#45423d;">If the button doesn't work, copy and paste this link into your browser:</p></td></tr>
<tr><td style="padding:8px 32px 0 32px;"><p style="margin:0;word-break:break-all;font-size:11px;line-height:1.7;color:#6b4f3a;"><a href="${link}" style="color:#6b4f3a;text-decoration:none;">${link}</a></p></td></tr>
<tr><td style="padding:28px 32px 32px 32px;text-align:center;"><p style="margin:0;font-size:11px;line-height:1.7;color:#86817a;">flò &middot; maison de confort</p></td></tr>
</table></td></tr></table></body></html>`;
  const res = await fetch("https://api.brevo.com/v3/smtp/email", {
    method: "POST",
    headers: { "api-key": env.BREVO_API_KEY, "Content-Type": "application/json", accept: "application/json" },
    body: JSON.stringify({
      sender: { email: "hello@floshops.com", name: "flò" },
      to: [{ email }],
      subject: "Sign in to flò",
      htmlContent: html
    })
  });
  if (!res.ok) {
    console.error("Brevo sign-in email", res.status, await res.text());
    return false;
  }
  return true;
}

/* ---------- Email sign-up ---------- */

async function subscribe(request, env, cors) {
  const { email } = await request.json().catch(() => ({}));
  if (typeof email !== "string" || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email) || email.length > 200) {
    return json({ error: "Please enter a valid email address." }, 400, cors);
  }
  const key = email.trim().toLowerCase();
  const now = Math.floor(Date.now() / 1000);
  // At most 8 sign-up attempts per connection per hour, so the form cannot be used to mail strangers or mint codes in bulk
  if (env.SUBSCRIBERS) {
    const ip = request.headers.get("CF-Connecting-IP") || "unknown";
    const rlKey = `signuprl:${ip}`;
    const tries = Number(await env.SUBSCRIBERS.get(rlKey)) || 0;
    if (tries >= 8) return json({ error: "Too many sign-ups from this connection. Please try again in an hour." }, 429, cors);
    await env.SUBSCRIBERS.put(rlKey, String(tries + 1), { expirationTtl: 3600 });
  }
  let saved = null;
  if (env.SUBSCRIBERS) {
    const raw = await env.SUBSCRIBERS.get(key);
    try { saved = raw ? JSON.parse(raw) : null; } catch { saved = { joined: raw }; }   // early sign-ups stored just a date
  }
  // one welcome code per email: signing up again shows the same code, as long as Stripe still knows it.
  // Codes made while the worker used a test key (or that were deleted in Stripe) don't exist in live mode,
  // so those are replaced with a fresh one below. If the check itself fails, keep the saved code.
  if (saved?.code && saved.expires > now) {
    const known = env.STRIPE_SECRET_KEY
      ? await stripe(env, `/promotion_codes?code=${encodeURIComponent(saved.code)}&active=true&limit=1`, { method: "GET" }).catch(() => null)
      : null;
    if (!known || known.data.length) {
      // repeat sign-up: email the same code again, at most once every 10 minutes per address.
      // Percent changes are not done here: this endpoint is unauthenticated, so it must not
      // retire a code. A signed-in account visit does that (refreshWelcomePercent).
      let emailed = false;
      if (env.SUBSCRIBERS && (!saved.mailed || now - saved.mailed > 600)) {
        emailed = await sendWelcomeEmail(env, key, { code: saved.code, percent: saved.percent, expires: saved.expires });
        if (emailed) await env.SUBSCRIBERS.put(key, JSON.stringify({ ...saved, mailed: now }));
      }
      // The code itself only goes to the inbox (or a signed-in account page): anyone can type any email here.
      return json({ ok: true, existing: true, emailed }, 200, cors);
    }
  }
  if (!env.STRIPE_SECRET_KEY) {
    // no Stripe yet: still build the email list (no welcome code until Stripe is connected)
    if (!env.SUBSCRIBERS && !env.BREVO_API_KEY) return json({ error: "Sign-ups aren't open yet." }, 503, cors);
    if (env.SUBSCRIBERS) await env.SUBSCRIBERS.put(key, JSON.stringify({ ...saved, joined: saved?.joined || new Date().toISOString() }));
    await addToEmailList(env, key, null);
    return json({ ok: true }, 200, cors);
  }
  const percent = welcomePercent(env);
  const expires = now + Number(env.WELCOME_DAYS || 60) * 86400;
  const code = `WELCOME-${randomCode(6)}`;
  // single use, and Stripe only accepts it from a customer with no earlier purchase
  try {
    await stripe(env, "/promotion_codes", { method: "POST", body: new URLSearchParams({
      coupon: await welcomeCoupon(env, percent), code, max_redemptions: "1", "restrictions[first_time_transaction]": "true",
      expires_at: String(expires), "metadata[email]": key
    }) });
  } catch (err) {
    console.error("Welcome code", err);
    return json({ error: "We couldn't make your welcome code. Please try again." }, 502, cors);
  }
  if (env.SUBSCRIBERS) {
    await env.SUBSCRIBERS.put(key, JSON.stringify({ ...saved, joined: saved?.joined || new Date().toISOString(), code, percent, expires, mailed: now }));
  }
  await addToEmailList(env, key, { code, percent, expires });
  const emailed = await sendWelcomeEmail(env, key, { code, percent, expires });
  return json({ ok: true, code, percent, expires, emailed }, 200, cors);
}

/* ---------- Contact form ---------- */

// Emails a message straight to the inbox via Brevo, so visitors never have to have a mail app
// configured. `company` is a honeypot: left blank by people, often filled in by bots.
async function contact(request, env, cors) {
  const { email, subject, message, company } = await request.json().catch(() => ({}));
  if (company) return json({ ok: true }, 200, cors);
  if (await ipLimited(env, request, "contactip", 5, 3600)) return json({ error: "Too many messages from this connection. Please try again in an hour." }, 429, cors);
  if (typeof email !== "string" || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email) || email.length > 200) {
    return json({ error: "Please enter a valid email address." }, 400, cors);
  }
  if (typeof message !== "string" || !message.trim() || message.length > 5000) {
    return json({ error: "Please enter a message." }, 400, cors);
  }
  if (typeof subject !== "string" || !subject.trim() || subject.length > 200) {
    return json({ error: "Please enter a subject." }, 400, cors);
  }
  if (!env.BREVO_API_KEY) return json({ error: "The contact form isn't set up yet." }, 503, cors);

  const subj = subject.trim();
  const inbox = env.CONTACT_EMAIL || "hello@floshops.com";
  const res = await fetch("https://api.brevo.com/v3/smtp/email", {
    method: "POST",
    headers: { "api-key": env.BREVO_API_KEY, "Content-Type": "application/json", accept: "application/json" },
    body: JSON.stringify({
      sender: { email: inbox, name: "flò contact form" },
      to: [{ email: inbox }],
      replyTo: { email },
      subject: `Contact form: ${subj}`,
      textContent: `From: ${email}\nSubject: ${subj}\n\n${message.trim()}`
    })
  });
  if (!res.ok) {
    console.error("Brevo contact", res.status, await res.text());
    return json({ error: "Something went wrong. Please try again." }, 502, cors);
  }
  return json({ ok: true }, 200, cors);
}

/* ---------- Order history ---------- */

// Shows a signed-in shopper their own past orders in-page, instead of sending them to Stripe's
// customer portal. The sessionToken proves who they are (looked up in KV, never trusted as-is) -
// only that verified email's orders are ever looked up, never a client-supplied one.
async function orders(request, env, cors) {
  const { sessionToken } = await request.json().catch(() => ({}));
  const email = await sessionEmail(env, sessionToken);
  if (!email) return json({ error: "Your session expired. Please sign in again." }, 401, cors);

  // ?email= is case-sensitive (Jane@Gmail.com would be missed); search isn't, but can lag a minute
  // behind a brand-new customer, so use both and drop duplicates.
  const [listed, found] = await Promise.all([
    stripe(env, `/customers?email=${encodeURIComponent(email)}&limit=5`, { method: "GET" }),
    stripe(env, `/customers/search?query=${encodeURIComponent(`email:'${email.replace(/'/g, "\\'")}'`)}&limit=10`, { method: "GET" })
      .catch(() => ({ data: [] }))
  ]);
  const customers = { data: [...new Map([...listed.data, ...found.data].map(c => [c.id, c])).values()] };
  if (!customers.data.length) return json({ orders: [] }, 200, cors);

  // A shopper can end up with more than one Stripe customer record (one per checkout, pre-portal-login),
  // so pull invoices for all of them and merge, rather than just the first.
  const lists = await Promise.all(
    customers.data.map(c => stripe(env, `/invoices?customer=${c.id}&status=paid&limit=10`, { method: "GET" }))
  );
  const list = lists.flatMap(l => l.data)
    .sort((a, b) => b.created - a.created)
    .slice(0, 10)
    .map(inv => ({
      number: inv.number,
      date: inv.created,
      total: inv.amount_paid / 100,
      items: inv.lines.data.map(li => ({ name: li.description, qty: li.quantity })),
      receiptUrl: inv.hosted_invoice_url
    }));
  return json({ orders: list }, 200, cors);
}

/* ---------- AI chat ---------- */

// Everything the chat is allowed to know. Keep this in sync with about.html's FAQ by hand -
// it's duplicated on purpose so a bad fetch or a parsing slip can never feed the model garbage.
const FLO_FACTS = `
You are the shopping assistant on flò's website (a small, made-to-order clothing brand).
Answer ONLY using the facts below. If something isn't covered here, say you're not sure and
suggest the contact page or hello@floshops.com instead of guessing. Never write file names like contact.html. Keep answers short (2-4 sentences),
friendly, and never invent prices, shipping times, or policies not listed here.

- Shipping: every piece is printed to order, ships within 3-7 business days, then a few more
  days in transit. Tracking is emailed the moment it ships. US only for now, no international.
- Fit: tops run slightly oversized. Take your usual size for the intended look, size down for a
  closer fit.
- Returns/exchanges: no change-of-mind returns, since nothing is made until it's ordered. If
  something arrives damaged, misprinted, or wrong, email within 30 days with a photo for a free
  replacement. We don't give refunds for change of mind, and the remedy for a damaged or wrong item
  is a replacement, not a refund.
- Cancelling: email within 12 hours of ordering to cancel and refund before production starts.
- Welcome code: join the email list for 15% off a first order, good for 60 days. Enter the personal WELCOME code in the discount box at checkout.
- Loyalty: 1 point per dollar spent on clothing (shipping doesn't count). At 100 points, a 10%
  off code is created automatically - check it on the account page.
- Codes can't be combined - one per order, whichever the customer prefers.
- Free shipping on orders over $75.
- Sign-in on the account page is a one-time email link, no password needed.
`.trim();

// Live, real product knowledge for the chat, built fresh from the same published catalog
// everyone sees - never typed by hand like FLO_FACTS, so it can't drift out of date or get
// a product wrong. Hidden products are left out on purpose, same as they're hidden on the site.
async function catalogSummary(env) {
  try {
    const catalog = await (await fetch(env.CATALOG_URL, { cf: { cacheTtl: 60 } })).json();
    const lines = catalog.products
      .filter(p => !p.hidden)
      .map(p => {
        const prices = p.sizePrices ? [p.price, ...Object.values(p.sizePrices)] : [p.price];
        const lo = Math.min(...prices), hi = Math.max(...prices);
        const price = lo === hi ? `$${lo}` : `$${lo}-$${hi}`;
        const colors = (p.colors || []).map(c => c.name).join(", ") || "n/a";
        return `- ${p.name} (${price}): ${p.description || ""} Colors: ${colors}.`;
      });
    if (!lines.length) return "";
    return `\n\nCurrent catalog (only mention items on this list, never a product not listed here):\n${lines.join("\n")}`;
  } catch {
    return "";   // catalog fetch failed: chat still works fine with just the facts above
  }
}

async function chat(request, env, cors) {
  if (memLimited(request, 15, 300000)) return json({ error: "You are sending messages quickly. Please try again in a few minutes." }, 429, cors);
  const { message, history } = await request.json().catch(() => ({}));
  if (typeof message !== "string" || !message.trim() || message.length > 500) {
    return json({ error: "Please enter a message." }, 400, cors);
  }
  if (!env.GEMINI_API_KEY) return json({ error: "Chat isn't set up yet." }, 503, cors);

  const facts = FLO_FACTS + await catalogSummary(env);

  // Keep only the last few turns, and only ever what this request's own caller sent - never
  // trust a client-supplied "history" to inject new instructions beyond plain chat turns.
  const turns = (Array.isArray(history) ? history.slice(-6) : [])
    .filter(h => h && typeof h.text === "string" && (h.role === "user" || h.role === "model"))
    .map(h => ({ role: h.role, parts: [{ text: h.text.slice(0, 500) }] }));
  turns.push({ role: "user", parts: [{ text: message.trim() }] });

  // The free tier can stall for a long time under load rather than failing fast, so every call
  // gets its own hard timeout - better a quick "try again" than a shopper staring at a spinner.
  const call = model => fetch(
    `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${env.GEMINI_API_KEY}`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: facts }] },
        contents: turns,
        generationConfig: { maxOutputTokens: 1024, temperature: 0.4 }
      }),
      signal: AbortSignal.timeout(10000)
    }
  );

  // The newest flash model gets hit hardest by everyone, so a 503 "high demand" on it falls
  // through to lighter/older models with their own, less contested capacity, rather than
  // retrying the same busy one repeatedly.
  // Free tier quotas (as low as 20 requests/day on some models) are set per model, so a 429 on
  // one doesn't mean the next is exhausted too - fall through on that, a 503, or a 404 (a model
  // name this key can't use at all) rather than giving up on the whole chain.
  const MODELS = ["gemini-3.8-flash", "gemini-3.7-flash", "gemini-flash-latest", "gemini-flash-lite-latest"];
  let res = null, data;
  for (const model of MODELS) {
    try {
      res = await call(model);
      if (res.status !== 503 && res.status !== 429 && res.status !== 404) break;
    } catch (err) {
      // A timeout or network error on this model: move on and try the next one instead of
      // failing the whole request over one bad attempt.
      console.error("Gemini", model, err.name === "TimeoutError" ? "timed out" : err.message);
      res = null;
    }
  }
  if (!res) {
    return json({ error: "Our assistant is a little busy right now. Try again in a moment, or use the contact page." }, 502, cors);
  }
  data = await res.json().catch(() => ({}));
  if (!res.ok) {
    console.error("Gemini", res.status, JSON.stringify(data));
    return json({ error: "Our assistant is a little busy right now. Try again in a moment, or use the contact page." }, 502, cors);
  }
  const reply = data.candidates?.[0]?.content?.parts?.[0]?.text;
  if (!reply) return json({ error: "Something went wrong. Please try again." }, 502, cors);
  return json({ reply }, 200, cors);
}

/* ---------- Loyalty points ---------- */

// Adds points for an order and, on crossing a LOYALTY_THRESHOLD multiple, mints a fresh reward code.
// Never throws: a points hiccup should never fail an order that already succeeded in Stripe and Printify.
async function awardPoints(env, email, dollars) {
  if (!env.SUBSCRIBERS || !dollars) return;
  try {
    const key = email.trim().toLowerCase();
    const raw = await env.SUBSCRIBERS.get(key);
    let saved = null;
    try { saved = raw ? JSON.parse(raw) : null; } catch { saved = null; }
    saved = saved || {};

    const threshold = Number(env.LOYALTY_THRESHOLD || 100);
    const percent = Number(env.LOYALTY_PERCENT || 15);
    const points = (saved.points || 0) + dollars;
    const earned = saved.rewardsEarned || 0;
    const nowEarned = Math.floor(points / threshold);

    let reward = saved.reward || null;
    if (nowEarned > earned) {
      const now = Math.floor(Date.now() / 1000);
      const expires = now + Number(env.LOYALTY_DAYS || 30) * 86400;
      const code = `LOYALTY-${randomCode(6)}`;
      await stripe(env, "/promotion_codes", { method: "POST", body: new URLSearchParams({
        coupon: await getOrCreateCoupon(env, `flo-loyalty-${percent}`, percent), code, max_redemptions: "1",
        expires_at: String(expires), "metadata[email]": key
      }) });
      reward = { code, percent, expires };
      await sendCodeEmail(env, key, reward, "loyalty");
    }
    await env.SUBSCRIBERS.put(key, JSON.stringify({ ...saved, points, rewardsEarned: nowEarned, reward }));
  } catch (err) {
    console.error("Loyalty points", err);
  }
}

// Looks up a shopper's points and any unredeemed reward code by email (no password: same lightweight
// model as the welcome code). Doesn't reveal whether an email has ever ordered beyond its own points.
async function rewards(request, env, cors) {
  const { email, sessionToken } = await request.json().catch(() => ({}));
  if (typeof email !== "string" || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
    return json({ error: "Please enter a valid email address." }, 400, cors);
  }
  if (!env.SUBSCRIBERS) return json({ error: "Rewards aren't set up yet." }, 503, cors);
  // Points are fine to look up by email, but discount codes only go to the signed-in owner of that email
  // (anyone can type any email here, so without this a stranger could read someone else's codes)
  const verified = sessionToken ? await sessionEmail(env, sessionToken) : null;
  const signedIn = !!verified && verified === email.trim().toLowerCase();
  const threshold = Number(env.LOYALTY_THRESHOLD || 100);
  const now = Math.floor(Date.now() / 1000);
  const raw = await env.SUBSCRIBERS.get(email.trim().toLowerCase());
  let saved = null;
  try { saved = raw ? JSON.parse(raw) : null; } catch { saved = null; }
  const points = saved?.points || 0;
  const reward = saved?.reward && saved.reward.expires > now ? saved.reward : null;
  // The original welcome code, so a signed-in shopper sees it on any device, not just the one
  // they joined from (that copy only lives in that browser's localStorage).
  // A signed-in visit also moves an older code onto the current WELCOME_PERCENT. Stripe will not
  // change a coupon's percent, so the old code is deactivated and a new one is issued.
  if (signedIn && saved?.code) saved = await refreshWelcomePercent(env, email.trim().toLowerCase(), saved);
  const welcome = saved?.code && saved.expires > now ? { code: saved.code, percent: saved.percent, expires: saved.expires } : null;
  return json({ points, threshold, toNextReward: threshold - (points % threshold), reward: signedIn ? reward : null, welcome: signedIn ? welcome : null, signedIn }, 200, cors);
}

// Add a sign-up to the Brevo list you send promotions from, with their welcome code as contact attributes
// (WELCOME_CODE, WELCOME_PERCENT, WELCOME_EXPIRES) so Brevo's welcome email can include it. Never blocks a sign-up.
async function addToEmailList(env, email, w) {
  if (!env.BREVO_API_KEY) return;
  const send = (attributes) => fetch("https://api.brevo.com/v3/contacts", {
    method: "POST",
    headers: { "api-key": env.BREVO_API_KEY, "Content-Type": "application/json", accept: "application/json" },
    body: JSON.stringify({ email, updateEnabled: true, ...(env.BREVO_LIST_ID ? { listIds: [Number(env.BREVO_LIST_ID)] } : {}), ...(attributes ? { attributes } : {}) })
  });
  try {
    const attrs = w ? { WELCOME_CODE: w.code, WELCOME_PERCENT: w.percent, WELCOME_EXPIRES: new Date(w.expires * 1000).toISOString().slice(0, 10) } : null;
    let res = await send(attrs);
    if (res.status === 400 && attrs) res = await send(null);   // attributes not created in Brevo yet: add the contact anyway
    if (!res.ok) console.error("Brevo", res.status, await res.text());
  } catch (err) {
    console.error("Brevo", err);
  }
}

// Emails the new sign-up their welcome code, so they have it outside this browser. Only runs when a code is first
// made (signing up again shows the saved code and sends nothing). Never blocks or fails a sign-up.
async function sendWelcomeEmail(env, email, w) { return sendCodeEmail(env, email, w, "welcome"); }

// When the store opens: Dec 11, 2026, 8:00 AM Eastern (13:00 UTC).
const STORE_OPENS_AT = Date.UTC(2026, 11, 11, 13, 0);

async function sendCodeEmail(env, email, w, kind) {
  if (!env.BREVO_API_KEY) return false;
  const loyalty = kind === "loyalty";
  const heading = loyalty ? `A thank you: ${w.percent}% off your next order` : `${w.percent}% off your first order`;
  const subject = loyalty ? `Your FLÒ reward: ${w.percent}% off` : `Your FLÒ code: ${w.percent}% off`;
  const rule = loyalty ? "One use, good until" : "One use, first order only, good until";
  const after = loyalty ? "Thank you for shopping with us." : (Date.now() < STORE_OPENS_AT ? "We will email you when the drop opens." : "The store is open. Happy shopping.");
  const until = new Date(w.expires * 1000).toLocaleDateString("en-US", { month: "long", day: "numeric", year: "numeric", timeZone: "UTC" });
  const shop = env.SITE_URL || "https://floshops.com";
  const html = `<!doctype html><html><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1.0"><title>Your FLÒ code</title></head>
<body style="margin:0;padding:0;background-color:#faf8f4;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Helvetica,Arial,sans-serif;color:#161513;">
<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background-color:#faf8f4;margin:0;padding:32px 16px;"><tr><td align="center">
<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:480px;background:#ffffff;border:1px solid #e2ddd4;">
<tr><td style="padding:32px 32px 8px 32px;text-align:center;font-size:28px;font-style:italic;font-family:Georgia,'Times New Roman',serif;">FLÒ</td></tr>
<tr><td style="padding:8px 32px 0 32px;text-align:center;"><p style="margin:0;font-size:22px;line-height:1.3;font-family:Georgia,'Times New Roman',serif;">${heading}</p></td></tr>
<tr><td style="padding:20px 32px 0 32px;text-align:center;"><div style="display:inline-block;border:1px dashed #6b4f3a;padding:14px 22px;font-size:20px;letter-spacing:.08em;font-weight:600;">${w.code}</div></td></tr>
<tr><td style="padding:16px 32px 0 32px;text-align:center;"><p style="margin:0;font-size:14px;line-height:1.7;color:#45423d;">Enter it in the discount box at checkout on <a href="${shop}" style="color:#6b4f3a;">floshops.com</a>. ${rule} ${until}. ${after}</p></td></tr>
<tr><td style="padding:24px 32px 28px 32px;text-align:center;"><p style="margin:0;font-size:11px;line-height:1.7;color:#86817a;">You joined the FLÒ list. Reply to this email and we will take you off it.</p></td></tr>
</table></td></tr></table></body></html>`;
  const text = `FLÒ\n\n${heading}: ${w.code}\n\nEnter it in the discount box at checkout on ${shop}. ${rule} ${until}. ${after}\n\nYou joined the FLÒ list. Reply to this email and we will take you off it.`;
  try {
    const res = await fetch("https://api.brevo.com/v3/smtp/email", {
      method: "POST",
      headers: { "api-key": env.BREVO_API_KEY, "Content-Type": "application/json", accept: "application/json" },
      body: JSON.stringify({
        sender: { email: "hello@floshops.com", name: "flò" },
        replyTo: { email: "hello@floshops.com" },
        to: [{ email }],
        subject,
        htmlContent: html,
        textContent: text
      })
    });
    if (!res.ok) { console.error("Brevo welcome email", res.status, await res.text()); return false; }
    return true;
  } catch (err) {
    console.error("Brevo welcome email", err);
    return false;
  }
}

// Stripe coupons can't change percent_off, so a saved welcome code from an older percent
// (flo-welcome-10) is replaced with a new single-use code on the current coupon. Same expiry,
// same first-order restriction. Already-redeemed codes are left alone. Only a signed-in account
// visit does this: the public sign-up endpoint must not be able to retire someone else's code.
async function refreshWelcomePercent(env, email, saved) {
  const percent = welcomePercent(env);
  const now = Math.floor(Date.now() / 1000);
  if (!saved?.code || !(saved.expires > now) || !env.STRIPE_SECRET_KEY) return saved;
  if (saved.replaced) {
    try {
      await deactivatePromotionCode(env, saved.replaced);
      delete saved.replaced;
      if (env.SUBSCRIBERS) await env.SUBSCRIBERS.put(email, JSON.stringify(saved));
    } catch (err) {
      console.error("Retire replaced welcome code", err);
    }
  }
  if (Number(saved.percent) === percent) return saved;
  let existing = null;
  try {
    const known = await stripe(env, `/promotion_codes?code=${encodeURIComponent(saved.code)}&limit=1`, { method: "GET" });
    existing = known.data && known.data[0];
  } catch (err) {
    console.error("Lookup welcome code", err);
    return saved;
  }
  if (existing && existing.times_redeemed > 0) return saved;
  const code = `WELCOME-${randomCode(6)}`;
  await stripe(env, "/promotion_codes", { method: "POST", body: new URLSearchParams({
    coupon: await welcomeCoupon(env, percent), code, max_redemptions: "1", "restrictions[first_time_transaction]": "true",
    expires_at: String(saved.expires), "metadata[email]": email, "metadata[replaces]": saved.code
  }) });
  const next = { ...saved, code, percent, replaced: saved.code };
  if (env.SUBSCRIBERS) await env.SUBSCRIBERS.put(email, JSON.stringify(next));
  await addToEmailList(env, email, { code, percent, expires: saved.expires });
  try {
    await deactivatePromotionCode(env, saved.code);
    delete next.replaced;
    if (env.SUBSCRIBERS) await env.SUBSCRIBERS.put(email, JSON.stringify(next));
  } catch (err) {
    console.error("Deactivate old welcome code", err);
  }
  return next;
}

async function deactivatePromotionCode(env, code) {
  const known = await stripe(env, `/promotion_codes?code=${encodeURIComponent(code)}&active=true&limit=1`, { method: "GET" });
  const old = known.data && known.data[0];
  if (!old) return;
  await stripe(env, `/promotion_codes/${old.id}`, { method: "POST", body: new URLSearchParams({ active: "false" }) });
}

// The coupon behind every welcome code, made the first time it's needed
async function welcomeCoupon(env, percent) {
  return getOrCreateCoupon(env, `flo-welcome-${percent}`, percent, `Welcome ${percent}% off`);
}

// A reusable percent-off coupon, made the first time its id is needed (coupons are shared across
// every promotion code at that percentage; each promotion code is still its own single-use code)
async function getOrCreateCoupon(env, id, percent, name) {
  try {
    await stripe(env, `/coupons/${id}`, { method: "GET" });
  } catch {
    await stripe(env, "/coupons", { method: "POST", body: new URLSearchParams({ id, percent_off: String(percent), duration: "once", name: name || `${percent}% off` }) });
  }
  return id;
}

// WELCOME-7K2QXF: no 0/O or 1/I/L, so codes are easy to read and type
function randomCode(n) {
  const abc = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
  return [...crypto.getRandomValues(new Uint8Array(n))].map(x => abc[x % abc.length]).join("");
}

/* ---------- Helpers ---------- */

async function stripe(env, path, init) {
  const res = await fetch(STRIPE + path, {
    ...init,
    headers: {
      Authorization: `Bearer ${env.STRIPE_SECRET_KEY}`,
      "Content-Type": "application/x-www-form-urlencoded",
      // pinned so Stripe changing its API can't break checkout or the welcome codes.
      // init.headers can override Stripe-Version for the one call that needs a newer version.
      "Stripe-Version": env.STRIPE_API_VERSION || "2024-06-20",
      ...(init && init.headers)
    }
  });
  const data = await res.json();
  if (!res.ok) throw new Error(`Stripe ${res.status}: ${JSON.stringify(data.error)}`);
  return data;
}

async function verifyStripeSignature(payload, header, secret) {
  if (!header || !secret) return false;
  const parts = Object.fromEntries(header.split(",").map(kv => kv.split("=")));
  const t = parts.t;
  const sigs = header.split(",").filter(kv => kv.startsWith("v1=")).map(kv => kv.slice(3));
  if (!t || !sigs.length || Math.abs(Date.now() / 1000 - Number(t)) > 300) return false;

  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${t}.${payload}`));
  const expected = [...new Uint8Array(mac)].map(b => b.toString(16).padStart(2, "0")).join("");
  return sigs.some(s => timingSafeEqual(s, expected));
}

function timingSafeEqual(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

// Per-connection limits. KV based (shared across the edge) for low-volume endpoints that send email; chat uses a
// cheap in-memory counter so it never spends KV writes.
async function ipLimited(env, request, name, max, ttl) {
  if (!env.SUBSCRIBERS) return false;
  const ip = request.headers.get("CF-Connecting-IP") || "unknown";
  const k = `${name}:${ip}`;
  const n = Number(await env.SUBSCRIBERS.get(k)) || 0;
  if (n >= max) return true;
  await env.SUBSCRIBERS.put(k, String(n + 1), { expirationTtl: ttl });
  return false;
}
const memHits = new Map();
function memLimited(request, max, windowMs) {
  const ip = request.headers.get("CF-Connecting-IP") || "unknown";
  const now = Date.now();
  const hits = (memHits.get(ip) || []).filter(t => now - t < windowMs);
  if (hits.length >= max) { memHits.set(ip, hits); return true; }
  hits.push(now); memHits.set(ip, hits);
  if (memHits.size > 5000) memHits.clear();
  return false;
}

function corsHeaders(request, env) {
  const origin = request.headers.get("Origin") || "";
  const allowed = (env.ALLOWED_ORIGINS || "").split(",").map(s => s.trim());
  return {
    "Access-Control-Allow-Origin": allowed.includes(origin) ? origin : allowed[0] || "",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    Vary: "Origin"
  };
}

function json(data, status, headers = {}) {
  return new Response(JSON.stringify(data), {
    status, headers: { ...headers, "Content-Type": "application/json" }
  });
}
