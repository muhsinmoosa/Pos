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

print("Hotel module (OpenFGA modular model: hotel.fga)")
recep_email = f"recep-{run}@pos.local"
recep_id = identity(recep_email, "Rita")
_, _, recep = sign_in(recep_id, "mobile")
R = recep["access_token"]
api(R, "GET", "/me")
st, inn, _ = api(O, "POST", "/businesses", {"name": "Sea View Inn", "storeName": "Beach", "timezone": "Asia/Kolkata",
                                            "modules": ["hotel"], "pricesIncludeTax": False})
check(st == 201 and inn["modules"] == ["hotel"] and inn["limits"]["hotel.rooms"] == 10, "hotel business (free: 10 rooms)")
prop = api(O, "GET", f"/businesses/{inn['id']}/stores")[1][0]
st, rt, _ = api(O, "POST", f"/businesses/{inn['id']}/hotel/room-types", {"name": "Deluxe", "code": "DLX", "baseRate": 300000, "taxRateBps": 1200})
check(st == 201, "owner adds a room type (can_manage_hotel)")
st, room, _ = api(O, "POST", f"/stores/{prop['id']}/hotel/rooms", {"roomTypeId": rt["id"], "number": "101"})
check(st == 201, "owner adds room 101")
st, _, _ = api(O, "POST", f"/stores/{prop['id']}/members", {"email": recep_email, "role": "receptionist"})
check(st == 201, "owner makes Rita a receptionist (hotel role)")
check(api(R, "POST", f"/stores/{prop['id']}/hotel/rooms", {"roomTypeId": rt["id"], "number": "102"})[0] == 403,
      "a receptionist can't add rooms")
import datetime, zoneinfo
today = datetime.datetime.now(zoneinfo.ZoneInfo("Asia/Kolkata")).date()
st, res, _ = api(R, "POST", f"/stores/{prop['id']}/hotel/reservations", {"guest": {"name": "Asha", "phone": "+91 9800000000"},
    "roomTypeId": rt["id"], "roomId": room["id"], "arrival": str(today), "departure": str(today + datetime.timedelta(days=2))})
check(st == 201 and res["nights"] == 2, "Rita books two nights in 101")
st, _, _ = api(R, "POST", f"/stores/{prop['id']}/hotel/reservations", {"guest": {"name": "Ben"}, "roomTypeId": rt["id"],
    "roomId": room["id"], "arrival": str(today + datetime.timedelta(days=1)), "departure": str(today + datetime.timedelta(days=3))})
check(st == 409, "double-booking 101 is refused by the database")
st, res, _ = api(R, "POST", f"/stores/{prop['id']}/hotel/reservations/{res['id']}/check-in")
check(st == 200 and res["status"] == "checked_in", "check-in")
st, res, _ = api(R, "POST", f"/stores/{prop['id']}/hotel/reservations/{res['id']}/folio", {"kind": "payment", "method": "card", "amount": 336000})
st, _, _ = api(R, "POST", f"/stores/{prop['id']}/hotel/reservations/{res['id']}/check-out")
check(st == 200, "leaving early: one night (₹3,360 incl. 12% tax) paid, checked out")
st, board, _ = api(R, "GET", f"/stores/{prop['id']}/hotel/board")
check(st == 200 and board[0]["room"]["housekeeping"] == "dirty", "room 101 is dirty on the board")

print("Tokens")
st, ref, _ = req("POST", cfg["tokenEndpoint"], {"grant_type": "refresh_token", "refresh_token": owner["refresh_token"],
                                                 "client_id": client["clientId"]}, form=True)
check(st == 200 and api(ref["access_token"], "GET", "/me")[0] == 200, "refresh token gives a working access token")
print("\nAll end-to-end checks passed.")
