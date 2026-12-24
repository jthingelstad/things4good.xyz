// The candle order service behind things4good.xyz/api/: one Lambda function, reserved concurrency 1, so
// a stock check and the write that follows never overlap and two buyers can't get the last candle.
//
//   GET  /api/stock   the order window, and what can be ordered at the current event: products, prices,
//                     quantities. No buyer data.
//   POST /api/order   validate, re-read stock from Grist, write the order, return the total.
//   GET  /api/seats   Maker Night seats left (the Golden Ticket's count), in every window, for the
//                     workflow that keeps the Maker Night page's count. No buyer data.
//   POST /api/subscribe  the site's sign-up form, in every window: check Turnstile, then add the address
//                     to the family's Buttondown list, which sends its own confirmation email. No Grist.
//
// The order windows (Jamie, 2026-11-07) make the sale two weeks long. Orders open about a week before
// the sale and take candles ahead of what is poured; they pause while the sale runs, because counts
// can't stay right with candles going out the door, and until the paper sheets are in and recounted;
// then they open for a week with whatever is left. See currentWindow.
//
// Prices and availability come only from Grist, never from the browser. Everything the distribution
// shows as a 403 or 404 becomes the site's HTML 404 page (CustomErrorResponses), so this answers only
// with 200, 400, 405, 409, 413, 422, 429, 500 and 503.
//
// Every order goes to all of the year's causes unless the buyer unchecks some (validate). The causes are
// Grist's names for them, from src/_data/causes.json through npm run infra -- orders.
//
// Every order carries a Cloudflare Turnstile token, checked before any call to Grist; a refused token
// is a 422, never a 403. Each new order then adds the buyer to the family's Buttondown list, without a
// confirmation email and never over an unsubscribe. A list failure is logged and never fails the order.
//
// A sign-up carries a Turnstile token too, solved for its own action, and is refused the same way. Nothing
// reaches Buttondown before the token passes, so a script can't have the list mail strangers.
//
// The Grist key, the document id, the Turnstile secret and the Buttondown key live in one secret, so none
// is in this public repo. Logs carry outcomes only: no name, email, phone, note or IP, and never the text
// of a Grist error.

const CANDLE = 'Candle';
const MAKER_NIGHT = 'Maker Night candle'; // The Golden Ticket: a seat at Maker Night, two to an order.
const MAKER_NIGHT_PER_ORDER = 2;

export const LIMITS = Object.freeze({
  bodyBytes: 8 * 1024,
  name: 100,
  email: 254,
  mobile: 30,
  note: 500,
  lineQuantity: 24, // The largest line in six years of orders.
  orderQuantity: 30, // The largest order in six years is 20 candles.
  ordersPerIpPerHour: 5,
  attemptsPerIpPerHour: 20,
  ordersPerHour: 30,
  signUpsPerIpPerHour: 5,
  signUpsPerHour: 60
});

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const HOUR = 3_600_000;
const FULFILLMENT = new Set(['Pickup', 'SPS delivery']);
// Grist's Where sold: every order here is Online. "At the event" is its default, for rows typed in at a sale.
const WHERE_SOLD = 'Online';
// Grist's Getting it by. A preorder is picked up at the sale; after it, buyers come to the family for theirs.
// Its keys are the two windows that take orders (isOpen).
const PICKUP = { preorder: 'Pickup at an event', after: 'Pickup from us' };
const STOCK_CACHE = 'public, max-age=60, s-maxage=300';

// The widget is set to these hosts in Cloudflare; a token solved anywhere else is refused here too.
const TURNSTILE_HOSTS = new Set(['things4good.xyz', 'www.things4good.xyz']);
// Each form's widget names its action, and a token solved for one form is refused on the other.
const TURNSTILE_ACTION = 'order';
const SIGN_UP_ACTION = 'subscribe';
// Codes that mean our secret or our request is wrong, or Cloudflare is, rather than the buyer's token.
const TURNSTILE_OURS = new Set(['missing-input-secret', 'invalid-input-secret', 'bad-request', 'internal-error']);
// A token is good once. A retry of the same order (the page resends after a 503) passes on the request
// id it already proved, for this long.
const VERIFIED_FOR = 15 * 60_000;
// Buttondown's answers for an address it already has, subscribed or not. Never resubscribed.
const LIST_ALREADY = new Set(['email_already_exists', 'subscriber_already_exists', 'subscriber_suppressed', 'subscriber_blocked']);

const clean = (value) => (typeof value === 'string' ? value.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim() : '');

// The same format scripts/import_preorders.py gives a phone in t4g-candles.
export function formatMobile(value) {
  const typed = clean(value);
  let digits = typed.replace(/\D/g, '');
  if (digits.length === 11 && digits[0] === '1') digits = digits.slice(1);
  return digits.length === 10 ? `(${digits.slice(0, 3)}) ${digits.slice(3, 6)}-${digits.slice(6)}` : typed;
}

//   preorder  open until `closes`, then paused. Regular candles have no cap: the family pours to fill
//             them, and Left going below zero in Grist is the list to pour. Everything else is capped.
//   paused    the sale is on, or its paper sheets and recount are not in yet. Opened again by hand.
//   after     post event: open until `closes`, then closed. Everything is capped at what is left.
//   closed    the rest of the year.
// An open window whose closing time is missing or unreadable is not open.
export const WINDOWS = Object.freeze(['preorder', 'paused', 'after', 'closed']);
const AFTERWARDS = { preorder: 'paused', after: 'closed' };
export const isOpen = (window) => Object.hasOwn(PICKUP, window);

export function currentWindow({ window, closes } = {}, at = Date.now()) {
  if (!WINDOWS.includes(window)) return 'closed';
  if (!isOpen(window)) return window;
  return at < Date.parse(closes) ? window : AFTERWARDS[window];
}

// The form sells everything the current event offers (Jamie, 2026-11-07: "a full sales order method").
// The Golden Ticket is behind goldenTicket, which went on once the Maker Night page's seat count followed
// Grist (toSeats). Left is the product's On hand in Grist (Jamie, 2026-12-10: stock is "just the candles we
// have made that are in our house and not sold", whatever the event), never below zero. A product with no
// On hand yet falls back to the offering's Made + Adjustment - Sold. `limit` is the most one order can
// take: what is left, at most 24, and at most two Golden Tickets. A preorder candle has no count (left is
// null), since it is poured to order. A product ticked Hide on site in Grist (the Puzzle) is left off,
// so it can be neither shown nor ordered. Nothing about any buyer is in here: Sold is one number per product.
export function toStock(rows, { window = 'after', goldenTicket = false } = {}) {
  const events = new Set(rows.map((row) => row.event));
  if (events.size > 1) throw new StepError('stock', 'more than one current event');
  const products = rows
    .filter((row) => goldenTicket || row.type !== MAKER_NIGHT)
    .filter((row) => !row.hidden)
    .map((row) => {
      const poured = window === 'preorder' && row.type === CANDLE;
      const counted = row.onHand !== null && row.onHand !== undefined && Number.isFinite(Number(row.onHand));
      const left = Math.max(0, counted
        ? Number(row.onHand)
        : (Number(row.made) || 0) + (Number(row.adjustment) || 0) - (Number(row.sold) || 0));
      const most = row.type === MAKER_NIGHT ? MAKER_NIGHT_PER_ORDER : LIMITS.lineQuantity;
      return {
        id: row.id,
        name: row.name,
        type: row.type,
        price: Number(row.price) || 0,
        left: poured ? null : left,
        limit: poured ? most : Math.min(left, most)
      };
    });
  return { eventId: rows[0]?.eventId ?? null, event: rows[0]?.event ?? null, products };
}

// The Maker Night seat count, for the page that shows it: the Golden Ticket's Left, the same number the
// form sells against, and Made + Adjustment as the total. Null when the current event has no Golden Ticket.
// Never more than one row, so the page can't add up two by mistake.
export function toSeats(rows) {
  const tickets = rows.filter((row) => row.type === MAKER_NIGHT);
  if (tickets.length > 1) throw new StepError('seats', 'more than one Golden Ticket');
  const [ticket] = tickets;
  if (!ticket) return { event: rows[0]?.event ?? null, total: null, left: null };
  const total = (Number(ticket.made) || 0) + (Number(ticket.adjustment) || 0);
  return { event: ticket.event, total, left: Math.max(0, total - (Number(ticket.sold) || 0)) };
}

// `causes` is this year's causes, as Grist names them in Orders.Causes.
export function validate(body, causes = []) {
  const errors = [];
  const requestId = typeof body.requestId === 'string' ? body.requestId : '';
  if (!UUID.test(requestId)) errors.push('requestId');
  const name = clean(body.name);
  if (!name || name.length > LIMITS.name) errors.push('name');
  const email = clean(body.email).toLowerCase();
  if (email.length > LIMITS.email || !EMAIL.test(email)) errors.push('email');
  const mobile = formatMobile(body.mobile);
  // Required, so the family can follow up (Jamie, 2026-11-07: "helpful for followup"). Seven
  // digits at least, so a stray "+" or "()" isn't taken for a number.
  if (mobile.length > LIMITS.mobile || !/^[\d\s()+.-]+$/.test(mobile) || mobile.replace(/\D/g, '').length < 7)
    errors.push('mobile');
  if (!FULFILLMENT.has(body.fulfillment)) errors.push('fulfillment');
  const note = clean(body.note);
  if (note.length > LIMITS.note) errors.push('note');

  const items = Array.isArray(body.items) ? body.items : [];
  const seen = new Set();
  let quantity = 0;
  let itemsValid = items.length > 0;
  for (const item of items) {
    const ok =
      item &&
      Number.isInteger(item.product) &&
      item.product > 0 &&
      !seen.has(item.product) &&
      Number.isInteger(item.quantity) &&
      item.quantity > 0 &&
      item.quantity <= LIMITS.lineQuantity;
    if (!ok) {
      itemsValid = false;
      break;
    }
    seen.add(item.product);
    quantity += item.quantity;
  }
  if (!itemsValid || quantity > LIMITS.orderQuantity) errors.push('items');

  // The page checks every cause and the buyer unchecks any to leave out (Jamie, 2026-11-07). All of them
  // is written as none: a blank Causes splits evenly across the year's causes, and the pick sheet marks
  // it ALL, as for every other preorder. Only a narrower pick is written, in this year's order. A page
  // from before the choice sends no causes, which is all of them.
  let picked = [];
  if (body.causes !== undefined) {
    const sent = Array.isArray(body.causes) ? body.causes : [];
    const known = new Set(causes);
    if (!sent.length || new Set(sent).size !== sent.length || !sent.every((cause) => known.has(cause))) errors.push('causes');
    else if (sent.length < known.size) picked = causes.filter((cause) => sent.includes(cause));
  }

  return errors.length
    ? { errors }
    : {
        order: {
          requestId: requestId.toLowerCase(),
          name,
          email,
          mobile,
          fulfillment: body.fulfillment,
          note,
          causes: picked,
          items: items.map(({ product, quantity: q }) => ({ product, quantity: q }))
        }
      };
}

class StepError extends Error {
  constructor(step, reason) {
    super(reason);
    this.step = step;
  }
}

// A sliding hour of timestamps per key. Reserved concurrency 1 means one environment holds the counts;
// they reset when Lambda replaces it, which is good enough to slow a script down on a family site.
function rateLimiter(now) {
  const hits = new Map();
  const recent = (key) => {
    const kept = (hits.get(key) ?? []).filter((time) => now() - time < HOUR);
    if (kept.length) hits.set(key, kept);
    else hits.delete(key);
    return kept;
  };
  return {
    count: (key) => recent(key).length,
    add: (key) => hits.set(key, [...recent(key), now()])
  };
}

const viewerIp = (headers = {}) => {
  const address = headers['cloudfront-viewer-address'] ?? '';
  // "1.2.3.4:5678" or "2001:db8::1:5678": the port is what follows the last colon.
  const index = address.lastIndexOf(':');
  return index > 0 ? address.slice(0, index) : 'unknown';
};

// What the hourly limits count: an IPv4 address, or an IPv6 /64, which is one home or phone however many
// addresses it picks and however each is written (as in roadsignmath.xyz's src/auth/auth.ts).
export function network(ip) {
  if (!ip.includes(':')) return ip;
  const [head, tail] = ip.toLowerCase().split('%')[0].split('::');
  const front = head ? head.split(':') : [];
  const back = tail ? tail.split(':') : [];
  // An IPv4 tail (::ffff:192.0.2.7) stands for two groups.
  const backLength = back.length + (back.at(-1)?.includes('.') ? 1 : 0);
  const groups = tail === undefined ? front : [...front, ...Array(Math.max(0, 8 - front.length - backLength)).fill('0'), ...back];
  const first = groups.slice(0, 4).map((group) => group.replace(/^0+(?=.)/, ''));
  while (first.length < 4) first.push('0');
  return `${first.join(':')}::/64`;
}

const json = (statusCode, body, cache = 'no-store') => ({
  statusCode,
  headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': cache },
  body: JSON.stringify(body)
});

const LOGGERS = { error: console.error, warn: console.warn };

export function createService({
  store,
  // ({ token, action }) => { ok, codes }, or throws when Turnstile can't answer. Without one, no order
  // and no sign-up gets in.
  verify = async () => {
    throw new StepError('turnstile', 'no verifier');
  },
  // ({ email, ip, signUp }) => { outcome: 'added' | 'already' | 'refused' | 'skipped', code }, or throws.
  // signUp is the sign-up form's add, which keeps Buttondown's confirmation email (buttondownSubscriber).
  subscribe = async () => ({ outcome: 'skipped' }),
  // { window, closes, goldenTicket, causes }: see currentWindow, toStock and validate. Without one,
  // nothing is open.
  orders = { window: 'closed' },
  now = Date.now,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  log = (entry) => (LOGGERS[entry.level] ?? console.log)(entry),
  // A known email and a new one take different numbers of Grist calls, so an order never answers
  // sooner than this, which covers both. It holds the one slot, and the page retries a 429.
  floorMs = 3000
} = {}) {
  const limiter = rateLimiter(now);
  const verified = new Map(); // requestId -> when its token passed.

  const rules = (window) => ({ window, goldenTicket: orders.goldenTicket === true });

  const stockResponse = async (window) => {
    const rows = await store.readStock();
    const { event, products } = toStock(rows, rules(window));
    // A counted product at zero comes too, with limit 0: the page shows it greyed with a Sold out stamp
    // (Jamie, 2026-12-16: "show the candles that we had for sale but are at ZERO"). One with no count
    // (never made, or the sale's scent-not-recorded line) stays off. The order route still refuses any
    // quantity over what is left.
    const counted = new Set(rows.filter((row) => row.onHand !== null && row.onHand !== undefined).map((row) => row.id));
    return json(
      200,
      { open: true, window, closes: orders.closes, event, products: products.filter((product) => product.limit > 0 || counted.has(product.id)) },
      STOCK_CACHE
    );
  };

  // A POST's JSON object, counted as one of its address's tries for the hour: { body, ip }, or { refusal }.
  const readPost = (event) => {
    const badRequest = { refusal: { response: json(400, { error: 'bad-request' }), outcome: 'bad-request' } };
    const raw = event.isBase64Encoded ? Buffer.from(event.body ?? '', 'base64').toString('utf8') : event.body ?? '';
    if (Buffer.byteLength(raw) > LIMITS.bodyBytes) return { refusal: { response: json(413, { error: 'too-large' }), outcome: 'too-large' } };
    if (!/^application\/json\b/i.test(event.headers?.['content-type'] ?? '')) return badRequest;

    let body;
    try {
      body = JSON.parse(raw);
    } catch {
      return badRequest;
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) return badRequest;

    const ip = viewerIp(event.headers);
    if (limiter.count(`attempt:${network(ip)}`) >= LIMITS.attemptsPerIpPerHour)
      return { refusal: { response: json(429, { error: 'slow-down' }), outcome: 'rate-limited' } };
    limiter.add(`attempt:${network(ip)}`);
    return { body, ip };
  };

  // trace collects what the final log line says beyond the outcome, and survives a throw.
  const placeOrder = async (event, window, trace) => {
    const { body, ip, refusal } = readPost(event);
    if (refusal) return refusal;

    // The trap: a generic refusal, not a fake success, so a real buyer whose browser filled the hidden
    // field is told it didn't work rather than left thinking it did.
    if (body.website) return { response: json(422, { error: 'invalid', fields: [] }), outcome: 'trap' };

    const { errors, order } = validate(body, orders.causes ?? []);
    if (errors) return { response: json(422, { error: 'invalid', fields: errors }), outcome: 'invalid' };

    for (const [id, at] of verified) if (now() - at >= VERIFIED_FOR) verified.delete(id);
    // The log says which way the check went: a fresh token that siteverify passed, or the bypass for a
    // request id that passed in the last 15 minutes.
    if (verified.has(order.requestId)) {
      trace.turnstile = 'reused';
    } else {
      const check = await verify({ token: body.turnstile });
      if (!check.ok) return { response: json(422, { error: 'turnstile' }), outcome: 'turnstile', codes: check.codes };
      verified.set(order.requestId, now());
      trace.turnstile = 'passed';
    }

    const sourceRow = `web ${order.requestId}`;
    const previous = await store.findOrder(sourceRow);
    if (previous && previous.lines > 0) return { response: json(200, { ok: true, total: previous.total }), outcome: 'duplicate', floor: true };

    if (limiter.count(`order:${network(ip)}`) >= LIMITS.ordersPerIpPerHour || limiter.count('orders') >= LIMITS.ordersPerHour)
      return { response: json(429, { error: 'slow-down' }), outcome: 'rate-limited' };

    // An attempt that died between the order and its lines left an empty order behind.
    if (previous) await store.removeOrder(previous.id);

    const stock = toStock(await store.readStock(), rules(window));
    if (!stock.eventId) throw new StepError('stock', 'no current event');
    const known = new Map(stock.products.map((product) => [product.id, product]));
    if (order.items.some((item) => !known.has(item.product)))
      return { response: json(422, { error: 'unknown-product' }), outcome: 'unknown-product' };

    const short = order.items
      .map((item) => ({ item, product: known.get(item.product) }))
      .filter(({ item, product }) => product.left !== null && item.quantity > product.left)
      .map(({ item, product }) => ({ id: product.id, name: product.name, asked: item.quantity, left: product.left }));
    if (short.length) return { response: json(409, { error: 'short', short }), outcome: 'short' };
    // More than one order may take, with enough left: only a third Golden Ticket, which the page never sends.
    if (order.items.some((item) => item.quantity > known.get(item.product).limit))
      return { response: json(422, { error: 'invalid', fields: ['items'] }), outcome: 'invalid' };

    const person = await store.findPerson(order.email);
    let personId = person?.id;
    let createdPerson = false;
    if (person) {
      // Never overwrite an existing person: only fill what is blank.
      const blanks = {};
      if (!person.name) blanks.Name = order.name;
      if (!person.mobile && order.mobile) blanks.Mobile = order.mobile;
      if (Object.keys(blanks).length) await store.fillPerson(person.id, blanks);
    } else {
      personId = await store.addPerson({
        Name: order.name,
        Type: 'Person',
        Email: order.email,
        Mobile: order.mobile,
        Notes: 'Added by the order form'
      });
      createdPerson = true;
    }

    try {
      // One order per call: several in one call break Sale_Order numbering. Sale_Order is left to its
      // trigger. Causes is left blank for all of them (validate), and is a Grist list ("L") otherwise.
      const orderId = await store.addOrder({
        Event: stock.eventId,
        Person: personId,
        Name_As_Typed: order.name,
        Where_Sold: WHERE_SOLD,
        Ordered_At: Math.floor(now() / 1000),
        Fulfillment_Method: order.fulfillment === 'Pickup' ? PICKUP[window] : order.fulfillment,
        Source_Row: sourceRow,
        Notes: order.note,
        ...(order.causes.length ? { Causes: ['L', ...order.causes] } : {}),
        // The done screen sends every buyer to /pay/, so the link is sent. Without it a preorder would sit
        // at Stage "Send link", which is for Google Form preorders that still need one.
        Payment_Link_Sent: true,
        Paid: false
      });
      await store.addLines(order.items.map((item) => ({ Order: orderId, Product: item.product, Quantity: item.quantity })));
    } catch (error) {
      await cleanUp(sourceRow, createdPerson ? personId : null);
      throw error;
    }

    limiter.add(`order:${network(ip)}`);
    limiter.add('orders');
    const total = order.items.reduce((sum, item) => sum + item.quantity * known.get(item.product).price, 0);
    return { response: json(200, { ok: true, total }), outcome: 'created', floor: true, list: await addToList(order.email, ip) };
  };

  // After the order is in, so the list can never cost a buyer their candles.
  const addToList = async (email, ip) => {
    try {
      const { outcome, code } = await subscribe({ email, ip });
      if (outcome === 'refused') log({ level: 'warn', route: 'order', outcome: 'list-refused', code: safeCode(code) });
      return outcome;
    } catch (error) {
      log({ level: 'error', route: 'order', outcome: 'list-failed', step: error.step ?? 'unknown', status: error.status });
      return 'failed';
    }
  };

  // The sign-up form. The order: the form's own checks (so a typo spends no token), the hour's limits,
  // Turnstile, and only then Buttondown, which mails the address a link to confirm. An address the list
  // already has answers like a new one, so the form can't be used to ask who is on it.
  const signUp = async (event, trace) => {
    const { body, ip, refusal } = readPost(event);
    if (refusal) return refusal;
    if (body.website) return { response: json(422, { error: 'invalid' }), outcome: 'trap' };
    const email = clean(body.email).toLowerCase();
    if (!email || email.length > LIMITS.email || !EMAIL.test(email)) return { response: json(422, { error: 'invalid' }), outcome: 'invalid' };
    if (limiter.count(`sign-up:${network(ip)}`) >= LIMITS.signUpsPerIpPerHour || limiter.count('sign-ups') >= LIMITS.signUpsPerHour)
      return { response: json(429, { error: 'slow-down' }), outcome: 'rate-limited' };

    const check = await verify({ token: body.turnstile, action: SIGN_UP_ACTION });
    if (!check.ok) return { response: json(422, { error: 'turnstile' }), outcome: 'turnstile', codes: check.codes };
    trace.turnstile = 'passed';
    limiter.add(`sign-up:${network(ip)}`);
    limiter.add('sign-ups');

    let added;
    try {
      added = await subscribe({ email, ip, signUp: true });
    } catch (error) {
      log({ level: 'error', route: 'subscribe', outcome: 'list-failed', step: error.step ?? 'unknown', status: error.status });
      return { response: json(503, { error: 'try-again' }), outcome: 'list-failed', list: 'failed' };
    }
    if (added.outcome === 'added' || added.outcome === 'already')
      return { response: json(200, { ok: true }), outcome: 'signed-up', list: added.outcome };
    if (added.outcome === 'refused') {
      log({ level: 'warn', route: 'subscribe', outcome: 'list-refused', code: safeCode(added.code) });
      return { response: json(422, { error: 'refused' }), outcome: 'list-refused', list: 'refused' };
    }
    // No Buttondown key in the secret: an order goes on without the list, a sign-up has nothing else to do.
    log({ level: 'error', route: 'subscribe', outcome: 'list-missing' });
    return { response: json(503, { error: 'try-again' }), outcome: 'list-missing', list: 'skipped' };
  };

  // Lines failed, or the answer to a write never came. Remove whatever this attempt left.
  const cleanUp = async (sourceRow, personId) => {
    try {
      const left = await store.findOrder(sourceRow);
      if (left) await store.removeOrder(left.id);
      if (personId) await store.removePerson(personId);
      log({ level: 'error', route: 'order', outcome: 'rolled-back' });
    } catch (error) {
      log({ level: 'error', route: 'order', outcome: 'rollback-failed', step: error.step ?? 'unknown' });
    }
  };

  const route = async (event, trace) => {
    const method = event.requestContext?.http?.method;
    const path = event.rawPath;
    const isStock = path === '/api/stock' && (method === 'GET' || method === 'HEAD');
    const isOrder = path === '/api/order' && method === 'POST';
    const isSeats = path === '/api/seats' && (method === 'GET' || method === 'HEAD');
    const isSignUp = path === '/api/subscribe' && method === 'POST';
    if (!isStock && !isOrder && !isSeats && !isSignUp)
      return { response: json(405, { error: 'not-allowed' }), route: 'other', outcome: 'not-allowed' };
    // Sign-ups answer in every window: the form is on the page for the months orders are shut.
    if (isSignUp) return { ...(await signUp(event, trace)), route: 'subscribe' };
    // Seats answer in every window: the Maker Night page counts them down long after orders shut, and
    // the count is one number with nothing about any buyer.
    if (isSeats) return { response: json(200, toSeats(await store.readStock()), STOCK_CACHE), route: 'seats', outcome: 'ok' };
    // Read per request, so a window closes on time with no deploy. Closed answers before any call to Grist.
    const window = currentWindow(orders, now());
    if (!isOpen(window)) return { response: json(503, { open: false, window }), route: isStock ? 'stock' : 'order', outcome: 'closed' };
    if (isStock) return { response: await stockResponse(window), route: 'stock', outcome: 'ok' };
    return { ...(await placeOrder(event, window, trace)), route: 'order' };
  };

  return {
    // Reached only by a direct invoke (npm run infra -- orders): a function URL event always carries
    // requestContext. Read only.
    async selfCheck() {
      const window = currentWindow(orders, now());
      // A shut window counts what the post-event week would offer.
      const { event, products } = toStock(await store.readStock(), rules(isOpen(window) ? window : 'after'));
      return { ok: Boolean(event), event, window, products: products.filter((product) => product.limit > 0).length };
    },

    async handle(event) {
      const started = now();
      let result;
      const trace = {};
      try {
        result = await route(event, trace);
      } catch (error) {
        const outcome = error.step === 'turnstile' ? 'turnstile-failed' : 'grist-failed';
        log({ level: 'error', outcome, step: error.step ?? 'unknown', status: error.status, codes: error.codes });
        const isPost = event.requestContext?.http?.method === 'POST';
        const failed =
          event.rawPath === '/api/subscribe' ? 'subscribe' : isPost ? 'order' : event.rawPath === '/api/seats' ? 'seats' : 'stock';
        result = { response: json(503, { error: 'try-again' }), route: failed, outcome, floor: failed === 'order' };
      }
      if (result.floor) {
        const wait = floorMs - (now() - started);
        if (wait > 0) await sleep(wait);
      }
      // Whether the viewer's address arrived, so a broken rate limit shows, never the address itself.
      log({
        level: 'info',
        route: result.route,
        outcome: result.outcome,
        status: result.response.statusCode,
        ms: now() - started,
        hasAddress: viewerIp(event.headers) !== 'unknown',
        ...(result.codes ? { codes: result.codes } : {}),
        ...(trace.turnstile ? { turnstile: trace.turnstile } : {}),
        ...(result.list ? { list: result.list } : {})
      });
      return result.response;
    }
  };
}

// The Grist side. Each named call is one API call, except findOrder and removeOrder, which take two.
export function gristStore({ apiKey, docId, fetch: fetchFn = fetch, base = 'https://docs.getgrist.com/api', onDenied = () => {} }) {
  const call = async (step, path, init = {}) => {
    let response;
    try {
      response = await fetchFn(`${base}/docs/${docId}${path}`, {
        ...init,
        headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
        signal: AbortSignal.timeout(6000)
      });
    } catch (cause) {
      throw new StepError(step, cause.name);
    }
    if (!response.ok) {
      if (response.status === 401 || response.status === 403) onDenied();
      const error = new StepError(step, `status ${response.status}`);
      error.status = response.status;
      throw error;
    }
    return response.json();
  };
  const post = (step, path, body, method = 'POST') => call(step, path, { method, body: JSON.stringify(body) });
  const sql = async (step, query, args = []) => (await post(step, '/sql', { sql: query, args })).records.map((r) => r.fields);
  const add = async (step, table, records) => (await post(step, `/tables/${table}/records`, { records: records.map((fields) => ({ fields })) })).records;

  return {
    readStock: () =>
      sql(
        'stock',
        `select e.id as eventId, e.Name as event, p.id as id, p.Name as name, p.Type as type,
                o.Price as price, o.Made as made, o.Adjustment as adjustment, o.Sold as sold, p.On_Hand as onHand,
                p.Hide_on_site as hidden
           from Offerings o
           join Events e on e.id = o.Event
           join Products p on p.id = o.Product
          where e.Is_Current = 1
          order by p.Type, p.Name`
      ),
    findOrder: async (sourceRow) => {
      const [order] = await sql(
        'find-order',
        `select o.id as id, o.Total as total, (select count(*) from Order_Lines l where l."Order" = o.id) as lines
           from Orders o where o.Source_Row = ? order by o.id limit 1`,
        [sourceRow]
      );
      return order ?? null;
    },
    findPerson: async (email) => {
      const [person] = await sql(
        'find-person',
        'select id, Name as name, Mobile as mobile from People where lower(Email) = ? order by id limit 1',
        [email]
      );
      return person ?? null;
    },
    fillPerson: (id, fields) => post('fill-person', '/tables/People/records', { records: [{ id, fields }] }, 'PATCH'),
    addPerson: async (fields) => (await add('add-person', 'People', [fields]))[0].id,
    addOrder: async (fields) => (await add('add-order', 'Orders', [fields]))[0].id,
    addLines: (lines) => add('add-lines', 'Order_Lines', lines),
    removeOrder: async (id) => {
      const lines = await sql('find-lines', 'select id from Order_Lines where "Order" = ?', [id]);
      const actions = [];
      if (lines.length) actions.push(['BulkRemoveRecord', 'Order_Lines', lines.map((line) => line.id)]);
      actions.push(['BulkRemoveRecord', 'Orders', [id]]);
      await post('remove-order', '/apply', actions);
    },
    removePerson: (id) => post('remove-person', '/apply', [['BulkRemoveRecord', 'People', [id]]])
  };
}

const safeCode = (code) => (typeof code === 'string' && /^[a-z0-9_-]{1,40}$/.test(code) ? code : 'other');

// Cloudflare's siteverify. No remoteip: a browser on two networks can reach Cloudflare over IPv6 and
// CloudFront over IPv4, and the token alone is the check Cloudflare documents.
export function turnstileVerifier({
  secret,
  fetch: fetchFn = fetch,
  url = 'https://challenges.cloudflare.com/turnstile/v0/siteverify',
  onDenied = () => {}
}) {
  return async ({ token, action = TURNSTILE_ACTION }) => {
    if (typeof token !== 'string' || !token || token.length > 2048) return { ok: false, codes: ['missing-input-response'] };
    let response;
    try {
      response = await fetchFn(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ secret, response: token }),
        signal: AbortSignal.timeout(5000)
      });
    } catch (cause) {
      throw new StepError('turnstile', cause.name);
    }
    if (!response.ok) {
      const error = new StepError('turnstile', `status ${response.status}`);
      error.status = response.status;
      throw error;
    }
    const result = await response.json();
    const codes = (Array.isArray(result['error-codes']) ? result['error-codes'] : []).slice(0, 5).map(safeCode);
    if (codes.some((code) => TURNSTILE_OURS.has(code))) {
      if (codes.includes('invalid-input-secret')) onDenied();
      const error = new StepError('turnstile', 'refused our request');
      error.codes = codes;
      throw error;
    }
    if (result.success !== true) return { ok: false, codes };
    if (!TURNSTILE_HOSTS.has(result.hostname)) return { ok: false, codes: ['wrong-hostname'] };
    if (result.action !== action) return { ok: false, codes: ['wrong-action'] };
    return { ok: true, codes: [] };
  };
}

// Buttondown. For an order, type regular skips the confirmation email: buying candles is the consent the
// page states. For the sign-up form (signUp) no type is sent, so Buttondown mails its link to confirm and
// the address stays unactivated until it is pressed: anyone can type anyone's address into that form. Its
// metadata is what Buttondown's own page for the list sends with Candle Fundraiser switched on.
// No collision header, so an address already there (subscribed or unsubscribed) is left alone. The
// person's IP goes along so Buttondown's firewall judges them, not the function's few addresses;
// its bypass header allows only five an hour.
export function buttondownSubscriber({
  apiKey,
  fetch: fetchFn = fetch,
  base = 'https://api.buttondown.com/v1',
  onDenied = () => {}
}) {
  return async ({ email, ip, signUp = false }) => {
    let response;
    try {
      response = await fetchFn(`${base}/subscribers`, {
        method: 'POST',
        headers: { Authorization: `Token ${apiKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email_address: email,
          ...(signUp
            ? { notes: 'Added by the sign-up form', metadata: { 'segment:Candles': 'True' } }
            : { type: 'regular', notes: 'Added by the order form' }),
          ...(ip && ip !== 'unknown' ? { ip_address: ip } : {})
        }),
        signal: AbortSignal.timeout(5000)
      });
    } catch (cause) {
      throw new StepError('buttondown', cause.name);
    }
    if (response.ok) return { outcome: 'added' };
    const body = await response.json().catch(() => ({}));
    const code = typeof body?.code === 'string' ? body.code : undefined;
    if (response.status === 409 || LIST_ALREADY.has(code)) return { outcome: 'already' };
    if ([400, 422, 429].includes(response.status)) return { outcome: 'refused', code: code ?? `status-${response.status}` };
    if (response.status === 401 || response.status === 403) onDenied();
    const error = new StepError('buttondown', `status ${response.status}`);
    error.status = response.status;
    throw error;
  };
}

// The real thing: credentials from Secrets Manager, read once per environment and read again if Grist
// turns the key down, so a rotated key needs no redeploy.
let credentials;
const readCredentials = async () => {
  if (!credentials) {
    const { SecretsManagerClient, GetSecretValueCommand } = await import('@aws-sdk/client-secrets-manager');
    const client = new SecretsManagerClient({});
    const { SecretString } = await client.send(new GetSecretValueCommand({ SecretId: process.env.SECRET_ID }));
    const { apiKey, docId, turnstileSecret, buttondownKey } = JSON.parse(SecretString);
    if (!apiKey || !docId) throw new StepError('secret', 'the secret has no key yet');
    credentials = { apiKey, docId, turnstileSecret, buttondownKey };
  }
  return credentials;
};

const lazyStore = {};
for (const method of [
  'readStock',
  'findOrder',
  'findPerson',
  'fillPerson',
  'addPerson',
  'addOrder',
  'addLines',
  'removeOrder',
  'removePerson'
]) {
  lazyStore[method] = async (...args) => {
    const { apiKey, docId } = await readCredentials();
    const store = gristStore({ apiKey, docId, onDenied: () => (credentials = undefined) });
    return store[method](...args);
  };
}

// Fails closed: with no Turnstile secret every order and every sign-up is a 503 and an alarm.
const lazyVerify = async (args) => {
  const { turnstileSecret } = await readCredentials();
  if (!turnstileSecret) throw new StepError('turnstile', 'the secret has no Turnstile key');
  return turnstileVerifier({ secret: turnstileSecret, onDenied: () => (credentials = undefined) })(args);
};

// Fails open: with no Buttondown key orders go through and nobody is added (a sign-up is a 503).
const lazySubscribe = async (args) => {
  const { buttondownKey } = await readCredentials();
  if (!buttondownKey) return { outcome: 'skipped' };
  return buttondownSubscriber({ apiKey: buttondownKey, onDenied: () => (credentials = undefined) })(args);
};

// Grist's names for this year's causes, joined with "|" (OrdersCauses in infra/templates.mjs).
const CAUSES = (process.env.ORDERS_CAUSES ?? '').split('|').filter(Boolean);

let service;
export const handler = async (event) => {
  service ??= createService({
    store: lazyStore,
    verify: lazyVerify,
    subscribe: lazySubscribe,
    orders: {
      window: process.env.ORDERS_WINDOW,
      closes: process.env.ORDERS_CLOSES,
      goldenTicket: process.env.ORDERS_GOLDEN_TICKET === 'true',
      causes: CAUSES
    }
  });
  if (event?.selfCheck) {
    try {
      const stock = await service.selfCheck();
      const { turnstileSecret, buttondownKey } = await readCredentials();
      // Which keys are in the secret, never their values.
      return {
        ...stock,
        ok: stock.ok && Boolean(turnstileSecret),
        turnstile: Boolean(turnstileSecret),
        list: Boolean(buttondownKey),
        causes: CAUSES.length
      };
    } catch (error) {
      return { ok: false, step: error.step ?? 'unknown', status: error.status };
    }
  }
  return service.handle(event);
};
