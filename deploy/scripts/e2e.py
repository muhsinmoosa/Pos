#!/usr/bin/env python3
"""End-to-end check of the running stack (docker compose + API): Kratos identities -> Hydra OAuth 2.0 code flow with
PKCE (login accepted through Hydra's admin API, standing in for the sign-in screen) -> API calls authorised by Hydra
token introspection and OpenFGA. Standard library only.  Usage: python3 deploy/scripts/e2e.py"""
import base64, hashlib, http.client, json, os, secrets, sys, uuid
from urllib.parse import urlencode, urlparse, parse_qs

API = os.environ.get("API", "http://localhost:8080")
KRATOS_ADMIN = os.environ.get("KRATOS_ADMIN", "http://localhost:4434")
HYDRA_ADMIN = os.environ.get("HYDRA_ADMIN", "http://localhost:4445")

def req(method, url, body=None, headers=None, form=False):
    u = urlparse(url)
    c = http.client.HTTPConnection(u.hostname, u.port, timeout=10)
    h = dict(headers or {})
    data = None
    if body is not None:
        data = urlencode(body) if form else json.dumps(body)
        h["Content-Type"] = "application/x-www-form-urlencoded" if form else "application/json"
    c.request(method, u.path + (("?" + u.query) if u.query else ""), data, h)
    r = c.getresponse()
    raw = r.read()
    try:
        out = json.loads(raw) if raw else None
    except ValueError:
        out = raw.decode(errors="replace")
    return r.status, out, r

def check(cond, msg):
    print(("  ok   " if cond else "  FAIL ") + msg)
    if not cond:
        sys.exit(1)

def identity(email, first):
    st, body, _ = req("POST", KRATOS_ADMIN + "/admin/identities", {
        "schema_id": "default", "traits": {"email": email, "name": {"first": first, "last": "Test"}},
        "verifiable_addresses": [{"value": email, "verified": True, "via": "email", "status": "completed"}],
        "credentials": {"password": {"config": {"password": secrets.token_urlsafe(16)}}}})
    check(st == 201, f"kratos identity {email} ({st})")
    return body["id"]

def sign_in(identity_id, client):
    """Authorization Code + PKCE against Hydra; returns the token response."""
    verifier = secrets.token_urlsafe(48)
    challenge = base64.urlsafe_b64encode(hashlib.sha256(verifier.encode()).digest()).rstrip(b"=").decode()
    cfg = req("GET", API + "/public/auth-config")[1]
    c = cfg["clients"][client]
    params = {"client_id": c["clientId"], "redirect_uri": c["redirectUri"], "response_type": "code",
              "scope": " ".join(cfg["scopes"]), "state": secrets.token_urlsafe(12),
              "code_challenge": challenge, "code_challenge_method": "S256"}
    url = cfg["authorizationEndpoint"] + "?" + urlencode(params)
    cookies = {}
    def follow(url):
        hdr = {"Cookie": "; ".join(f"{k}={v}" for k, v in cookies.items())} if cookies else {}
        st, _, r = req("GET", url, headers=hdr)
        for k, v in r.getheaders():
            if k.lower() == "set-cookie":
                name, val = v.split(";")[0].split("=", 1)
                cookies[name] = val
        return st, r.getheader("Location")
    st, loc = follow(url)
    check(st in (302, 303) and "login_challenge=" in loc, "hydra sends the browser to the sign-in screen")
    lc = parse_qs(urlparse(loc).query)["login_challenge"][0]
    st, body, _ = req("PUT", HYDRA_ADMIN + "/admin/oauth2/auth/requests/login/accept?" + urlencode({"login_challenge": lc}),
                      {"subject": identity_id, "remember": False})
    check(st == 200, "login accepted for the kratos identity")
    loc = body["redirect_to"]
    for _ in range(8):  # through Hydra to the app's redirect URI
        if loc.startswith(c["redirectUri"]):
            break
        st, loc = follow(loc)
        if "consent_challenge=" in (loc or ""):
            # What the sign-in UI's consent route does: our clients are marked skip_consent, so accept with no screen.
            cc = parse_qs(urlparse(loc).query)["consent_challenge"][0]
            st, creq, _ = req("GET", HYDRA_ADMIN + "/admin/oauth2/auth/requests/consent?" + urlencode({"consent_challenge": cc}))
            check(creq["client"].get("skip_consent") is True, "client is first-party (skip_consent), no consent screen")
            st, body, _ = req("PUT", HYDRA_ADMIN + "/admin/oauth2/auth/requests/consent/accept?" + urlencode({"consent_challenge": cc}),
                              {"grant_scope": creq["requested_scope"], "grant_access_token_audience": creq["requested_access_token_audience"]})
            loc = body["redirect_to"]
    q = parse_qs(urlparse(loc).query)
    check("code" in q and q["state"][0] == params["state"], f"authorization code returned to {c['redirectUri']}")
    st, tok, _ = req("POST", cfg["tokenEndpoint"], {"grant_type": "authorization_code", "code": q["code"][0],
        "redirect_uri": c["redirectUri"], "client_id": c["clientId"], "code_verifier": verifier}, form=True)
    check(st == 200 and tok.get("access_token") and tok.get("refresh_token"), "code exchanged for access + refresh tokens (PKCE)")
    return cfg, c, tok

def api(tok, method, path, body=None):
    return req(method, API + path, body, {"Authorization": "Bearer " + tok})

print("Sign-in")
run = uuid.uuid4().hex[:6]
owner_email, cashier_email = f"owner-{run}@pos.local", f"cashier-{run}@pos.local"
owner_id, cashier_id = identity(owner_email, "Olivia"), identity(cashier_email, "Carl")
cfg, client, owner = sign_in(owner_id, "desktop")
_, _, cashier = sign_in(cashier_id, "mobile")
O, C = owner["access_token"], cashier["access_token"]

print("API with Hydra tokens")
st, me, _ = api(O, "GET", "/me")
check(st == 200 and me["user"]["email"] == owner_email and me["user"]["name"] == "Olivia Test", "/me knows the kratos identity")
check(req("GET", API + "/me", headers={"Authorization": "Bearer nonsense"})[0] == 401, "a made-up token is refused")
st, biz, _ = api(O, "POST", "/businesses", {"name": "Corner Grocery", "storeName": "Main", "timezone": "Asia/Kolkata",
                                            "modules": ["retail"]})
check(st == 201 and biz["plan"] == "free" and biz["usage"]["stores"] == 1 and biz["modules"] == ["retail"],
      "retail business on the free plan with its first store")
check(api(O, "GET", f"/businesses/{biz['id']}/hotel/room-types")[0] == 404, "hotel routes are off for a retail business")
store = api(O, "GET", f"/businesses/{biz['id']}/stores")[1][0]
st, _, _ = api(O, "POST", f"/businesses/{biz['id']}/stores", {"name": "Second", "code": "S2"})
check(st == 402, "a second store needs Pro (402)")
st, milk, _ = api(O, "POST", f"/businesses/{biz['id']}/retail/products", {"name": "Milk 1L", "price": 6400, "taxRateBps": 500, "barcode": run + "01"})
check(st == 201, "product created (OpenFGA: owner can_manage_catalog)")

print("Staff through OpenFGA")
api(C, "GET", "/me")  # first request copies the cashier into users
check(api(C, "GET", f"/stores/{store['id']}/retail/catalog")[0] == 404, "cashier can't see the store before being added")
st, _, _ = api(O, "POST", f"/stores/{store['id']}/members", {"email": cashier_email, "role": "cashier"})
check(st == 201, "owner adds the cashier by verified email")
st, cat, _ = api(C, "GET", f"/stores/{store['id']}/retail/catalog?barcode={run}01")
check(st == 200 and cat["total"] == 1, "cashier now reads the store catalog")
sale = {"id": str(uuid.uuid4()), "lines": [{"productId": milk["id"], "quantity": 2}], "payments": [{"method": "cash", "amount": 20000}]}
st, s, _ = api(C, "POST", f"/stores/{store['id']}/retail/sales", sale)
check(st == 201 and s["total"] == 12800 and s["change"] == 7200 and s["receiptNo"] == "MAIN-000001", "cashier rings up a sale")
check(api(C, "POST", f"/stores/{store['id']}/retail/sales", sale)[0] == 200, "resending the sale is idempotent")
check(api(C, "POST", f"/stores/{store['id']}/retail/sales/{s['id']}/refunds",
          {"id": str(uuid.uuid4()), "method": "cash", "lines": [{"lineId": s["lines"][0]["id"], "quantity": 1}]})[0] == 403,
      "cashier can't refund")
check(api(C, "POST", f"/businesses/{biz['id']}/retail/products", {"name": "x", "price": 1})[0] == 403, "cashier can't edit the catalog")
st, rep, _ = api(O, "GET", f"/stores/{store['id']}/retail/reports/daily")
check(st == 200 and rep["total"] == 12800 and rep["byMethod"]["cash"] == 12800, "owner sees the daily report")

print("Restaurant module (hotel): KOT, recipe stock, Swiggy via the sandbox provider")
waiter_email = f"waiter-{run}@pos.local"
waiter_id = identity(waiter_email, "Wasim")
_, _, waiter = sign_in(waiter_id, "mobile")
W = waiter["access_token"]
api(W, "GET", "/me")
st, rb, _ = api(O, "POST", "/businesses", {"name": "Paragon Hotel", "storeName": "MG Road", "timezone": "Asia/Kolkata",
                                           "modules": ["restaurant"]})
check(st == 201 and rb["modules"] == ["restaurant"] and rb["limits"]["restaurant.menu_items"] == 100,
      "restaurant business (free: 100 active dishes)")
outlet = api(O, "GET", f"/businesses/{rb['id']}/stores")[1][0]
B, S = f"/businesses/{rb['id']}/restaurant", f"/stores/{outlet['id']}/restaurant"
st, chicken, _ = api(O, "POST", B + "/ingredients", {"name": "Chicken", "unit": "kg", "cost": 24000})
st, biryani, _ = api(O, "POST", B + "/items", {"name": "Chicken biryani", "shortCode": "CB", "price": 25000, "foodType": "non_veg",
                                              "recipe": [{"ingredientId": chicken["id"], "quantity": 0.25}]})
check(st == 201 and biryani["recipe"][0]["quantity"] == 0.25, "owner adds a dish with its recipe (can_manage_menu)")
api(O, "POST", S + "/stock/adjustments", {"ingredientId": chicken["id"], "change": 0.75, "reason": "purchase"})
st, table, _ = api(O, "POST", S + "/tables", {"name": "T1", "seats": 4})
st, _, _ = api(O, "POST", f"/stores/{outlet['id']}/members", {"email": waiter_email, "role": "waiter"})
check(st == 201, "owner makes Wasim a waiter (restaurant role)")
check(api(W, "POST", B + "/items", {"name": "x", "price": 1})[0] == 403, "a waiter can't edit the menu")
st, o, _ = api(W, "POST", S + "/orders", {"type": "dine_in", "tableId": table["id"], "covers": 2,
                                          "lines": [{"itemId": biryani["id"], "quantity": 2}]})
check(st == 201 and o["total"] == 50000, "Wasim opens T1 with two biryanis")
st, o, _ = api(W, "POST", S + f"/orders/{o['id']}/kot")
menu = {m["id"]: m for m in api(W, "GET", S + "/menu")[1]}
check(st == 200 and len(o["kots"]) == 1 and menu[biryani["id"]]["outlet"]["portionsLeft"] == 1,
      "KOT sent: 0.5 kg chicken used, one biryani left")
check(api(W, "POST", S + f"/orders/{o['id']}/payments", {"method": "cash", "amount": 50000})[0] == 403,
      "a waiter can't take payment (biller/manager)")
api(O, "POST", S + f"/orders/{o['id']}/bill")
st, o, _ = api(O, "POST", S + f"/orders/{o['id']}/payments", {"method": "upi", "amount": 50000})
check(st == 201 and o["status"] == "paid", "billed and paid by UPI; table free")

st, conn, _ = api(O, "PUT", S + "/online/connections/sandbox", {"platforms": ["swiggy", "zomato"]})
check(st == 200 and conn["webhookToken"], "outlet connected to the sandbox provider (stands in for UrbanPiper)")
api(O, "PUT", S + f"/online/items/{biryani['id']}", {"listed": True})
hook = urlparse(conn["webhookUrl"]).path
order = {"Order": {"ExternalID": f"UP-{run}", "Platform": "swiggy", "PlatformOrderID": "SW-1", "CustomerName": "Asha",
                   "Lines": [{"ItemRef": biryani["id"], "Name": "Chicken biryani", "Quantity": 1, "UnitPrice": 27500, "Total": 27500}],
                   "Total": 27500}}
st, _, _ = req("POST", API + hook, order)
check(st == 200, "a Swiggy order arrives on the outlet's webhook")
online_orders = api(W, "GET", S + "/orders?type=online&status=running")[1]["items"]
check(len(online_orders) == 1 and online_orders[0]["online"]["status"] == "placed", "it shows up as a restaurant order (placed)")
st, oo, _ = api(W, "POST", S + f"/orders/{online_orders[0]['id']}/online-status", {"status": "accepted"})
menu = {m["id"]: m for m in api(W, "GET", S + "/menu")[1]}
check(st == 200 and len(oo["kots"]) == 1 and not menu[biryani["id"]]["outlet"]["available"],
      "accepted: KOT to the kitchen, last chicken used, biryani sold out (goes out of stock online)")
st, _, _ = req("POST", API + hook, {"Status": {"ExternalID": f"UP-{run}", "Status": "completed"}})
oo = api(W, "GET", S + f"/orders/{oo['id']}")[1]
check(oo["online"]["status"] == "completed" and oo["status"] == "paid", "the platform completes it: paid online")

print("Tokens")
st, ref, _ = req("POST", cfg["tokenEndpoint"], {"grant_type": "refresh_token", "refresh_token": owner["refresh_token"],
                                                 "client_id": client["clientId"]}, form=True)
check(st == 200 and api(ref["access_token"], "GET", "/me")[0] == 200, "refresh token gives a working access token")
print("\nAll end-to-end checks passed.")
