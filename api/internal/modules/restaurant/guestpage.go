package restaurant

// guestPage is the page a table's QR code opens: the dine-in menu, a basket, and the table's order. It talks to
// <its own URL>/menu and /order. Kept dependency-free so it loads fast on any phone.
const guestPage = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Order at your table</title>
<style>
:root{--bg:#fafaf9;--card:#fff;--text:#1c1917;--muted:#78716c;--line:#e7e5e4;--accent:#b91c1c}
@media (prefers-color-scheme:dark){:root{--bg:#1c1917;--card:#292524;--text:#fafaf9;--muted:#a8a29e;--line:#44403c;--accent:#f87171}}
*{box-sizing:border-box}body{margin:0;font:16px/1.4 system-ui,sans-serif;background:var(--bg);color:var(--text)}
header{padding:16px;border-bottom:1px solid var(--line)}h1{font-size:20px;margin:0}small{color:var(--muted)}
main{padding:0 16px 120px}h2{font-size:15px;margin:20px 0 8px;color:var(--muted);text-transform:uppercase;letter-spacing:.04em}
.item{background:var(--card);border:1px solid var(--line);border-radius:10px;padding:12px;margin-bottom:8px}
.row{display:flex;justify-content:space-between;gap:8px;align-items:center}.desc{color:var(--muted);font-size:14px}
.veg{display:inline-block;width:10px;height:10px;border-radius:2px;margin-right:6px;background:#16a34a}.non_veg{background:#b91c1c}.egg{background:#ca8a04}
button{font:inherit;border-radius:8px;border:1px solid var(--line);background:var(--card);color:var(--text);padding:6px 12px;cursor:pointer}
button.primary{background:var(--accent);color:#fff;border:0;padding:12px 16px;width:100%}
fieldset{border:0;padding:0;margin:8px 0}legend{font-size:14px;color:var(--muted)}label{display:block;font-size:14px;padding:2px 0}
footer{position:fixed;left:0;right:0;bottom:0;padding:12px 16px;background:var(--bg);border-top:1px solid var(--line)}
.status{font-size:13px;color:var(--muted)}.err{color:var(--accent)}
</style></head><body>
<header><h1 id="title">Menu</h1><small id="sub"></small></header>
<main><section id="order"></section><section id="menu">Loading…</section></main>
<footer><div id="msg" class="status"></div><button class="primary" id="send" hidden>Send order</button></footer>
<script>
const base = location.pathname.replace(/\/$/, '');
let fmt = (n) => String(n), basket = [], menu = null;
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
async function api(path, body) {
  const r = await fetch(base + path, body ? {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(body)} : {});
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.message || j.error || 'Something went wrong');
  return j;
}
function choices(it) {
  let h = '';
  if (it.variants.length) h += '<fieldset><legend>Choose one</legend>' + it.variants.map((v, i) =>
    '<label><input type="radio" name="v' + it.id + '" value="' + v.id + '"' + (i ? '' : ' checked') + '> ' + esc(v.name) + ' · ' + fmt(v.price) + '</label>').join('') + '</fieldset>';
  for (const g of it.addonGroups) h += '<fieldset><legend>' + esc(g.name) + (g.minSelect ? ' (choose ' + g.minSelect + (g.maxSelect > g.minSelect ? '–' + g.maxSelect : '') + ')' : ' (up to ' + g.maxSelect + ')') + '</legend>' +
    g.addons.map((a) => '<label><input type="checkbox" name="a' + it.id + '" value="' + a.id + '"> ' + esc(a.name) + (a.price ? ' +' + fmt(a.price) : '') + '</label>').join('') + '</fieldset>';
  return h;
}
function render() {
  const cats = {};
  for (const it of menu.items) (cats[it.category] = cats[it.category] || []).push(it);
  $('menu').innerHTML = Object.keys(cats).map((c) => '<h2>' + esc(c) + '</h2>' + cats[c].map((it) =>
    '<div class="item"><div class="row"><div><span class="veg ' + it.foodType + '"></span><b>' + esc(it.name) + '</b></div><div>' +
    (it.variants.length ? '' : fmt(it.price)) + '</div></div>' + (it.description ? '<div class="desc">' + esc(it.description) + '</div>' : '') +
    choices(it) + '<div class="row"><span></span><button data-add="' + it.id + '">Add</button></div></div>').join('')).join('') || 'Nothing to order right now.';
  showBasket();
}
function showBasket() {
  const n = basket.reduce((s, l) => s + l.quantity, 0);
  $('send').hidden = n === 0;
  $('send').textContent = 'Send order (' + n + ' item' + (n === 1 ? '' : 's') + ')';
}
document.addEventListener('click', (e) => {
  const id = e.target.getAttribute && e.target.getAttribute('data-add');
  if (!id) return;
  const v = document.querySelector('input[name="v' + id + '"]:checked');
  const addons = [...document.querySelectorAll('input[name="a' + id + '"]:checked')].map((x) => x.value);
  basket.push({itemId: id, variantId: v ? v.value : '', addons, quantity: 1});
  $('msg').textContent = 'Added. Add more, then send.';
  showBasket();
});
$('send').onclick = async () => {
  $('send').disabled = true;
  try {
    const o = await api('/order', {lines: basket});
    basket = []; showBasket(); showOrder(o);
    $('msg').textContent = 'Sent. A waiter will confirm it shortly.';
  } catch (err) { $('msg').innerHTML = '<span class="err">' + esc(err.message) + '</span>'; }
  $('send').disabled = false;
};
const words = {waiting: 'waiting for a waiter', accepted: 'confirmed', in_kitchen: 'in the kitchen', rejected: 'not available'};
function showOrder(o) {
  $('order').innerHTML = o.lines.length ? '<h2>Your table</h2>' + o.lines.map((l) => '<div class="row"><span>' + l.quantity + ' × ' +
    esc(l.name) + ' <span class="status">' + words[l.status] + '</span></span><span>' + fmt(l.amount) + '</span></div>').join('') +
    '<div class="row"><b>Total so far</b><b>' + fmt(o.total) + '</b></div>' : '';
}
(async () => {
  try {
    menu = await api('/menu');
    const nf = new Intl.NumberFormat(undefined, {style: 'currency', currency: menu.currency});
    const d = nf.resolvedOptions().maximumFractionDigits;
    fmt = (n) => nf.format(n / Math.pow(10, d));
    $('title').textContent = menu.outlet; $('sub').textContent = 'Table ' + menu.table;
    render();
    const poll = async () => { try { showOrder(await api('/order')); } catch (e) {} };
    poll(); setInterval(poll, 15000);
  } catch (err) { $('menu').innerHTML = '<p class="err">' + esc(err.message) + '</p>'; }
})();
</script></body></html>`
